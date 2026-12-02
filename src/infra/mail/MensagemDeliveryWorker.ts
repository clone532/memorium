import fs from "fs/promises";
import path from "path";
import { PoolClient } from "pg";
import { connection } from "../Connection";
import { transporter } from "./NodeMailer";

const privateMessageDirectory = path.resolve(process.cwd(), "private-uploads", "messages");
const retryLimit = 8;
const leaseMinutes = 30;

type DestinatarioFila = {
    id: number;
    email: string;
};

type AnexoFila = {
    nome_original: string;
    caminho_privado: string;
    tipo_mime: string;
};

type MensagemFila = {
    id: number;
    titulo: string;
    conteudo: string;
    destinatario_id: number;
    email: string;
    anexos: AnexoFila[];
};

async function removerArquivosAnexos(caminhos: string[]) {
    for (const caminho of caminhos) {
        try {
            await fs.unlink(path.resolve(privateMessageDirectory, path.basename(caminho)));
        } catch (error) {
            const code = error && typeof error === "object" && "code" in error ? error.code : null;
            if (code !== "ENOENT") {
                console.error("Não foi possível remover anexo de mensagem enviada:", error);
            }
        }
    }
}

async function recuperarEnviosInterrompidos(client: PoolClient) {
    await client.query(
        `UPDATE destinatario_mensagem
         SET status_envio = 'falha',
             proxima_tentativa_em = CASE WHEN tentativas < $1 THEN CURRENT_TIMESTAMP ELSE NULL END,
             ultimo_erro = 'Envio interrompido antes da confirmação do SMTP.'
         WHERE status_envio = 'enviando'
           AND proxima_tentativa_em <= CURRENT_TIMESTAMP`,
        [retryLimit]
    );

    await client.query(
        `UPDATE mensagem m
         SET status = CASE
             WHEN EXISTS (
                 SELECT 1 FROM destinatario_mensagem dm
                 WHERE dm.fkmensagem = m.id AND dm.status_envio = 'enviado'
             ) THEN 'parcialmente_enviada'
             ELSE 'falha'
         END
         WHERE m.status = 'enviando'
           AND NOT EXISTS (
               SELECT 1 FROM destinatario_mensagem dm
               WHERE dm.fkmensagem = m.id AND dm.status_envio = 'enviando'
           )`
    );
}

async function reservarMensagem(client: PoolClient): Promise<MensagemFila | null> {
    await client.query("BEGIN");
    try {
        await recuperarEnviosInterrompidos(client);
        const candidate = await client.query(
            `SELECT m.id
             FROM mensagem m
             WHERE m.status IN ('agendada', 'pronta_para_envio', 'parcialmente_enviada', 'falha')
               AND (
                   m.status = 'pronta_para_envio'
                   OR (
                       m.data_envio IS NULL
                       AND m.status IN ('parcialmente_enviada', 'falha')
                   )
                   OR m.data_envio <= CURRENT_TIMESTAMP
               )
               AND EXISTS (
                   SELECT 1
                   FROM destinatario_mensagem dm
                   WHERE dm.fkmensagem = m.id
                     AND dm.status_envio IN ('pendente', 'falha')
                     AND dm.tentativas < $1
                     AND (dm.proxima_tentativa_em IS NULL
                          OR dm.proxima_tentativa_em <= CURRENT_TIMESTAMP)
               )
             ORDER BY COALESCE(m.data_envio, m.criado_em), m.id
             FOR UPDATE OF m SKIP LOCKED
             LIMIT 1`,
            [retryLimit]
        );

        if (!candidate.rows[0]) {
            await client.query("COMMIT");
            return null;
        }

        const idMensagem = candidate.rows[0].id as number;
        const mensagem = await client.query(
            `SELECT id, titulo, conteudo
             FROM mensagem
             WHERE id = $1`,
            [idMensagem]
        );
        const destinatario = await client.query(
            `WITH selecionado AS (
                 SELECT id
                 FROM destinatario_mensagem
                 WHERE fkmensagem = $1
                   AND status_envio IN ('pendente', 'falha')
                   AND tentativas < $2
                   AND (proxima_tentativa_em IS NULL
                        OR proxima_tentativa_em <= CURRENT_TIMESTAMP)
                 ORDER BY id
                 FOR UPDATE SKIP LOCKED
                 LIMIT 1
             )
             UPDATE destinatario_mensagem dm
             SET status_envio = 'enviando',
                 tentativas = dm.tentativas + 1,
                 proxima_tentativa_em = CURRENT_TIMESTAMP + ($3 * INTERVAL '1 minute')
             FROM selecionado
             WHERE dm.id = selecionado.id
             RETURNING dm.id, dm.fkdestinatario`,
            [idMensagem, retryLimit, leaseMinutes]
        );

        if (!destinatario.rows[0]) {
            await client.query("COMMIT");
            return null;
        }

        const contato = await client.query(
            `SELECT email FROM destinatario WHERE id = $1`,
            [destinatario.rows[0].fkdestinatario]
        );
        const anexos = await client.query(
            `SELECT nome_original, caminho_privado, tipo_mime
             FROM anexo_mensagem
             WHERE fkmensagem = $1
             ORDER BY id`,
            [idMensagem]
        );
        await client.query(
            `UPDATE mensagem
             SET status = 'enviando', tentativas_envio = tentativas_envio + 1
             WHERE id = $1`,
            [idMensagem]
        );
        await client.query("COMMIT");

        return {
            id: idMensagem,
            titulo: mensagem.rows[0].titulo,
            conteudo: mensagem.rows[0].conteudo,
            destinatario_id: destinatario.rows[0].id,
            email: contato.rows[0].email,
            anexos: anexos.rows
        };
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    }
}

async function finalizarEntrega(
    client: PoolClient,
    entrega: MensagemFila,
    erro?: unknown
): Promise<string[]> {
    await client.query("BEGIN");
    try {
        const mensagem = await client.query(
            `SELECT id, fkusuario, titulo
             FROM mensagem
             WHERE id = $1
             FOR UPDATE`,
            [entrega.id]
        );
        if (!mensagem.rows[0]) {
            await client.query("COMMIT");
            return [];
        }

        if (erro === undefined) {
            await client.query(
                `UPDATE destinatario_mensagem
                 SET status_envio = 'enviado',
                     enviado_em = CURRENT_TIMESTAMP,
                     proxima_tentativa_em = NULL,
                     ultimo_erro = NULL
                 WHERE id = $1 AND status_envio = 'enviando'`,
                [entrega.destinatario_id]
            );
        } else {
            const detalhe = erro instanceof Error ? erro.message : String(erro);
            await client.query(
                `UPDATE destinatario_mensagem
                 SET status_envio = 'falha',
                     proxima_tentativa_em = CASE
                         WHEN tentativas < $2 THEN CURRENT_TIMESTAMP + (
                             LEAST(POWER(2, GREATEST(tentativas - 1, 0)) * 60, 86400)
                             * INTERVAL '1 second'
                         )
                         ELSE NULL
                     END,
                     ultimo_erro = $3
                 WHERE id = $1 AND status_envio = 'enviando'`,
                [entrega.destinatario_id, retryLimit, detalhe.slice(0, 1000)]
            );
        }

        const messageStatus = await client.query(
            `SELECT
                COUNT(*) FILTER (WHERE status_envio = 'enviado')::int AS enviados,
                COUNT(*) FILTER (WHERE status_envio <> 'enviado')::int AS nao_enviados,
                COUNT(*) FILTER (WHERE status_envio IN ('pendente', 'enviando'))::int AS ativos,
                COUNT(*) FILTER (WHERE status_envio = 'falha' AND tentativas < $2)::int AS retentaveis,
                COUNT(*) FILTER (WHERE status_envio = 'falha' AND tentativas >= $2)::int AS falhas_permanentes
             FROM destinatario_mensagem
             WHERE fkmensagem = $1`,
            [entrega.id, retryLimit]
        );
        const counts = messageStatus.rows[0];
        const todosEnviados = counts.enviados > 0
            && counts.nao_enviados === 0;
        if (todosEnviados) {
            const anexos = await client.query(
                `SELECT caminho_privado
                 FROM anexo_mensagem
                 WHERE fkmensagem = $1`,
                [entrega.id]
            );
            await client.query(
                `INSERT INTO notificacao (fkusuario, titulo, conteudo)
                 VALUES ($1, $2, $3)`,
                [
                    mensagem.rows[0].fkusuario,
                    "Mensagem enviada",
                    `A mensagem "${mensagem.rows[0].titulo}" foi enviada para todos os destinatários.`
                ]
            );
            await client.query(`UPDATE biografia SET fkmensagem = NULL WHERE fkmensagem = $1`, [entrega.id]);
            await client.query(`DELETE FROM destinatario_mensagem WHERE fkmensagem = $1`, [entrega.id]);
            await client.query(`DELETE FROM mensagem WHERE id = $1`, [entrega.id]);
            await client.query("COMMIT");
            return anexos.rows.map((anexo) => anexo.caminho_privado as string);
        }

        const status = counts.ativos > 0 || counts.retentaveis > 0 || counts.falhas_permanentes > 0
            ? counts.enviados > 0 ? 'parcialmente_enviada' : 'falha'
            : counts.enviados > 0 ? 'enviada' : 'falha';

        await client.query(
            `UPDATE mensagem
             SET status = $2::varchar,
                 enviado_em = CASE WHEN $2::varchar = 'enviada' THEN CURRENT_TIMESTAMP ELSE enviado_em END,
                 proxima_tentativa_em = NULL,
                 ultimo_erro = CASE WHEN $2::varchar = 'falha' THEN $3::text ELSE NULL END
             WHERE id = $1`,
            [entrega.id, status, erro instanceof Error ? erro.message.slice(0, 1000) : null]
        );
        await client.query("COMMIT");
        return [];
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    }
}

async function limparMensagemJaEnviada(client: PoolClient): Promise<string[] | null> {
    await client.query("BEGIN");
    try {
        const mensagem = await client.query(
            `SELECT m.id, m.fkusuario, m.titulo
             FROM mensagem m
             WHERE m.status = 'enviada'
               AND EXISTS (
                   SELECT 1 FROM destinatario_mensagem dm
                   WHERE dm.fkmensagem = m.id
               )
               AND NOT EXISTS (
                   SELECT 1 FROM destinatario_mensagem dm
                   WHERE dm.fkmensagem = m.id
                     AND dm.status_envio <> 'enviado'
               )
             ORDER BY m.id
             FOR UPDATE OF m SKIP LOCKED
             LIMIT 1`
        );
        if (!mensagem.rows[0]) {
            await client.query("COMMIT");
            return null;
        }

        const anexos = await client.query(
            `SELECT caminho_privado
             FROM anexo_mensagem
             WHERE fkmensagem = $1`,
            [mensagem.rows[0].id]
        );
        await client.query(
            `INSERT INTO notificacao (fkusuario, titulo, conteudo)
             VALUES ($1, $2, $3)`,
            [
                mensagem.rows[0].fkusuario,
                "Mensagem enviada",
                `A mensagem "${mensagem.rows[0].titulo}" foi enviada para todos os destinatários.`
            ]
        );
        await client.query(
            `UPDATE biografia SET fkmensagem = NULL WHERE fkmensagem = $1`,
            [mensagem.rows[0].id]
        );
        await client.query(
            `DELETE FROM destinatario_mensagem WHERE fkmensagem = $1`,
            [mensagem.rows[0].id]
        );
        await client.query(`DELETE FROM mensagem WHERE id = $1`, [mensagem.rows[0].id]);
        await client.query("COMMIT");
        return anexos.rows.map((anexo) => anexo.caminho_privado as string);
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    }
}

async function enviarMensagem(entrega: MensagemFila) {
    if (!process.env.EMAIL_USER) {
        throw new Error("EMAIL_USER não está configurado.");
    }

    const escapeHtml = (value: string) => value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");

    const attachments = await Promise.all(entrega.anexos.map(async (anexo) => {
        const filename = path.basename(anexo.caminho_privado);
        const filePath = path.resolve(privateMessageDirectory, filename);
        await fs.access(filePath);
        const previewableInline = anexo.tipo_mime.startsWith("image/");
        const previewableDocument = anexo.tipo_mime === "application/pdf";
        return {
            filename: anexo.nome_original,
            path: filePath,
            contentType: anexo.tipo_mime,
            ...(previewableInline || previewableDocument
                ? {
                    cid: `arquivo-${entrega.anexos.indexOf(anexo)}@memorium`,
                    contentDisposition: "inline"
                }
                : {})
        };
    }));

    const previews: string[] = [];
    for (let index = 0; index < entrega.anexos.length; index++) {
        const anexo = entrega.anexos[index];
        const filename = escapeHtml(anexo.nome_original);
        const cid = `arquivo-${index}@memorium`;

        if (anexo.tipo_mime.startsWith("image/")) {
            previews.push(`
                <div style="margin:16px 0;">
                    <div style="font-weight:bold;margin-bottom:6px;">${filename}</div>
                    <img src="cid:${cid}" alt="${filename}" style="max-width:100%;height:auto;border-radius:6px;">
                </div>
            `);
        } else if (anexo.tipo_mime === "application/pdf") {
            previews.push(`
                <div style="margin:16px 0;">
                    <div style="font-weight:bold;margin-bottom:6px;">${filename}</div>
                    <iframe src="cid:${cid}" title="${filename}" style="width:100%;height:480px;border:1px solid #ddd;"></iframe>
                </div>
            `);
        } else if (anexo.tipo_mime === "text/plain" || anexo.tipo_mime === "text/csv") {
            const filePath = path.resolve(privateMessageDirectory, path.basename(anexo.caminho_privado));
            const content = await fs.readFile(filePath, "utf8");
            const previewText = content.length > 5000
                ? `${content.slice(0, 5000)}\n\n[Prévia limitada aos primeiros 5000 caracteres.]`
                : content;
            previews.push(`
                <div style="margin:16px 0;">
                    <div style="font-weight:bold;margin-bottom:6px;">${filename}</div>
                    <pre style="max-height:320px;overflow:auto;padding:12px;background:#f5f5f5;border:1px solid #ddd;white-space:pre-wrap;">${escapeHtml(previewText)}</pre>
                </div>
            `);
        }
    }

    const attachmentNames = entrega.anexos
        .map((anexo) => `<li>${escapeHtml(anexo.nome_original)}</li>`)
        .join("");
    const html = `
        <div style="font-family:Arial,sans-serif;color:#222;">
            ${entrega.conteudo ? `<div style="white-space:pre-wrap;">${escapeHtml(entrega.conteudo)}</div>` : ""}
            ${previews.length ? `<div style="margin-top:20px;">${previews.join("")}</div>` : ""}
            ${entrega.anexos.length
                ? `<div style="margin-top:20px;"><strong>Arquivos anexados</strong><ul>${attachmentNames}</ul></div>`
                : ""}
        </div>
    `;

    await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: entrega.email,
        subject: entrega.titulo,
        text: entrega.conteudo || "Esta mensagem contém arquivos anexados.",
        html,
        attachments
    });
}

export async function processarFilaMensagens() {
    const client = await connection.connect();
    try {
        let processadas = 0;
        while (true) {
            const anexosDeMensagemAnterior = await limparMensagemJaEnviada(client);
            if (anexosDeMensagemAnterior !== null) {
                await removerArquivosAnexos(anexosDeMensagemAnterior);
                processadas++;
                continue;
            }

            const entrega = await reservarMensagem(client);
            if (!entrega) {
                return processadas;
            }

            let erroEnvio: unknown;
            try {
                await enviarMensagem(entrega);
            } catch (error) {
                erroEnvio = error;
                console.error(`Falha ao enviar mensagem ${entrega.id} para ${entrega.email}:`, error);
            }
            const anexosExcluidos = await finalizarEntrega(client, entrega, erroEnvio);
            await removerArquivosAnexos(anexosExcluidos);
            processadas++;
        }
    } finally {
        client.release();
    }
}

export function iniciarWorkerMensagens() {
    let executando = false;
    const executar = async () => {
        if (executando) {
            return;
        }
        executando = true;
        try {
            const count = await processarFilaMensagens();
            if (count > 0) {
                console.log(`Worker de mensagens processou ${count} entrega(s).`);
            }
        } catch (error) {
            console.error("Erro no worker de envio de mensagens:", error);
        } finally {
            executando = false;
        }
    };

    void executar();
    return setInterval(() => void executar(), 15_000);
}

import { db } from "@/src/database/database";
import { Directory, File, Paths } from "expo-file-system";

export interface prova_sync_saed {
  id_prova_sync?: number;
  id_avaliacao_saed_mob: number;
  id_disciplina?: number | null;
  qr_code: string;
  arq_prova: string;
  data_sync: string;

  // 0 = aguardando IA, 1 = corrigida
  sincronizado: number;

  // 0 = pendente, 1 = enviado ao sistema web
  sincronizado_servidor?: number;
}

// ─── Gerenciamento de arquivos ─────────────────────────

function getDirGabaritos(): Directory {
  const dir = new Directory(Paths.document, "gabaritos");

  if (!dir.exists) {
    dir.create();
  }

  return dir;
}

// Copia a imagem para o armazenamento permanente
export async function copiarImagemParaPermanente(
  uriOrigem: string,
): Promise<string> {
  const dir = getDirGabaritos();
  const origem = new File(uriOrigem);

  if (!origem.exists) {
    throw new Error("Imagem de origem não encontrada.");
  }

  const identificador = Math.random().toString(36).substring(2, 10);

  const nomeArquivo = `gabarito_${Date.now()}_${identificador}.jpg`;

  const destino = new File(dir, nomeArquivo);

  origem.copy(destino);

  console.log("[Gabarito] Imagem salva:", destino.uri);

  return destino.uri;
}

// Verifica se a imagem permanece no dispositivo
export function imagemExiste(caminho: string): boolean {
  try {
    return new File(caminho).exists;
  } catch {
    return false;
  }
}

// Converte a imagem armazenada para Base64
export async function converterImagemBase64(caminho: string): Promise<string> {
  const arquivo = new File(caminho);

  if (!arquivo.exists) {
    throw new Error("Imagem da prova não encontrada.");
  }

  const base64 = await arquivo.base64();

  if (!base64) {
    throw new Error("Não foi possível converter a imagem.");
  }

  console.log("[Gabarito] Imagem convertida para Base64.");

  return base64;
}

// Exclui a imagem quando não for mais necessária
export async function apagarImagem(caminho: string): Promise<void> {
  try {
    const file = new File(caminho);

    if (file.exists) {
      file.delete();

      console.log("[Gabarito] Imagem excluída:", caminho);
    }
  } catch (error) {
    console.warn("[Gabarito] Erro ao excluir imagem:", error);
  }
}

// ─── Banco de dados ────────────────────────────────────

// Salva provas corrigidas ou pendentes de correção
export async function salvaGabarito(dados: prova_sync_saed[]): Promise<void> {
  await db.withExclusiveTransactionAsync(async (tx) => {
    for (const prova of dados) {
      await tx.runAsync(
        `
        INSERT INTO prova_sync_saed (
          id_avaliacao_saed_mob,
          id_disciplina,
          qr_code,
          arq_prova,
          data_sync,
          sincronizado,
          sincronizado_servidor
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
        [
          Number(prova.id_avaliacao_saed_mob),
          prova.id_disciplina ?? null,
          prova.qr_code,
          prova.arq_prova,
          prova.data_sync || new Date().toISOString(),
          prova.sincronizado ?? 0,
          prova.sincronizado_servidor ?? 0,
        ],
      );
    }
  });

  console.log("[Gabarito] Total de provas salvas:", dados.length);
}

// Salva uma prova individual e retorna seu ID local
export async function salvarProvaIndividual(
  prova: prova_sync_saed,
): Promise<number> {
  const resultado = await db.runAsync(
    `
    INSERT INTO prova_sync_saed (
      id_avaliacao_saed_mob,
      id_disciplina,
      qr_code,
      arq_prova,
      data_sync,
      sincronizado,
      sincronizado_servidor
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    [
      Number(prova.id_avaliacao_saed_mob),
      prova.id_disciplina ?? null,
      prova.qr_code,
      prova.arq_prova,
      prova.data_sync || new Date().toISOString(),
      prova.sincronizado ?? 0,
      prova.sincronizado_servidor ?? 0,
    ],
  );

  console.log("[Gabarito] Prova individual salva:", resultado.lastInsertRowId);

  return resultado.lastInsertRowId;
}

// ─── Processamento pela IA ─────────────────────────────

// Retorna provas pendentes de correção pela IA
export async function obterPendentes(): Promise<prova_sync_saed[]> {
  return await db.getAllAsync<prova_sync_saed>(
    `
    SELECT *
    FROM prova_sync_saed
    WHERE sincronizado = 0
    ORDER BY data_sync ASC
    `,
  );
}

// Marca como corrigida e registra a disciplina
export async function marcarSincronizado(
  id_prova_sync: number,
  _caminhoImagem: string,
  id_disciplina: number,
): Promise<void> {
  if (!Number.isSafeInteger(id_disciplina) || id_disciplina <= 0) {
    throw new Error("ID da disciplina inválido.");
  }

  const resultado = await db.runAsync(
    `
    UPDATE prova_sync_saed
    SET
      sincronizado = 1,
      id_disciplina = ?
    WHERE id_prova_sync = ?
    `,
    [id_disciplina, id_prova_sync],
  );

  if (resultado.changes === 0) {
    throw new Error("Prova não encontrada no SQLite.");
  }

  console.log("========== PROVA CORRIGIDA ==========");
  console.log("ID da prova:", id_prova_sync);
  console.log("ID da disciplina:", id_disciplina);
  console.log("Sincronizado IA: 1");
  console.log("=====================================");
}

// Retorna quantidade de provas pendentes da IA
export async function contarPendentes(): Promise<number> {
  const result = await db.getFirstAsync<{
    total: number;
  }>(
    `
    SELECT COUNT(*) AS total
    FROM prova_sync_saed
    WHERE sincronizado = 0
    `,
  );

  return result?.total ?? 0;
}

// ─── Sincronização com o sistema web ────────────────────

// Retorna provas corrigidas ainda não enviadas ao servidor
export async function obterPendentesServidor(): Promise<prova_sync_saed[]> {
  return await db.getAllAsync<prova_sync_saed>(
    `
    SELECT *
    FROM prova_sync_saed
    WHERE sincronizado = 1
      AND sincronizado_servidor = 0
      AND id_disciplina IS NOT NULL
      AND id_disciplina > 0
    ORDER BY data_sync ASC
    `,
  );
}

// Retorna quantidade de provas pendentes do servidor
export async function contarPendentesServidor(): Promise<number> {
  const result = await db.getFirstAsync<{
    total: number;
  }>(
    `
    SELECT COUNT(*) AS total
    FROM prova_sync_saed
    WHERE sincronizado = 1
      AND sincronizado_servidor = 0
    `,
  );

  return result?.total ?? 0;
}

// Marca como enviada após confirmação do servidor
export async function marcarSincronizadoServidor(
  id_prova_sync: number,
): Promise<void> {
  const resultado = await db.runAsync(
    `
    UPDATE prova_sync_saed
    SET sincronizado_servidor = 1
    WHERE id_prova_sync = ?
      AND sincronizado = 1
      AND id_disciplina IS NOT NULL
      AND id_disciplina > 0
    `,
    [id_prova_sync],
  );

  if (resultado.changes === 0) {
    throw new Error("Não foi possível marcar a prova como sincronizada.");
  }

  console.log("[Gabarito] Prova sincronizada com o servidor:", id_prova_sync);
}

// ─── Consultas individuais ─────────────────────────────

// Obtém prova pelo ID local
export async function obterGabarito(
  id_prova_sync: number,
): Promise<prova_sync_saed[]> {
  return await db.getAllAsync<prova_sync_saed>(
    `
    SELECT *
    FROM prova_sync_saed
    WHERE id_prova_sync = ?
    `,
    [Number(id_prova_sync)],
  );
}

import {
  converterImagemBase64,
  marcarSincronizadoServidor,
  obterPendentesServidor,
} from "@/src/database/services/leitorGabaritoRepository";
import { inserirRespostasAunos } from "@/src/services/listaProvaService";
import { db } from "../database";

// Interfaces para tipagem no TypeScript
export interface DisciplinaAgrupada {
  id_disciplina: number;
  qtd_questoes: number;
  desc_disciplina: string;
  qtd_respondida: number;
}

export interface ProvaAgrupadaAluno {
  id_estudante_origem: number;
  nome_estudante: string;
  disciplinas: DisciplinaAgrupada[];
}

export async function listaRespostasPorAluno(): Promise<ProvaAgrupadaAluno[]> {
  const result = await db.getAllAsync<{
    id_estudante_origem: number;
    nome_estudante: string;
    disciplinas: string; // Vem como string do SQLite (json_group_array)
  }>(`
    SELECT
        arps.id_estudante_origem,
        aes.nome_estudante,
        json_group_array(
            json_object(
                'id_disciplina', arps.id_disciplina,
                'desc_disciplina', disc.desc_disciplina,
                'qtd_questoes', arps.qtd_questoes,
                'qtd_respondida', arps.qtd_respondida
            )
        ) AS disciplinas
    FROM (
        SELECT
            id_estudante_origem,
            id_disciplina,
            COUNT(id_questao) AS qtd_questoes,
            COUNT(is_marcada) AS qtd_respondida
        FROM aluno_respostas_prova_saed
        GROUP BY id_estudante_origem, id_disciplina
    ) arps
    JOIN ava_estudante_saed aes ON aes.id_estudante_origem = arps.id_estudante_origem
    LEFT JOIN (
        SELECT DISTINCT id_disciplina, desc_disciplina 
        FROM ava_questoes_saed_mob
    ) disc ON disc.id_disciplina = arps.id_disciplina
    GROUP BY
        arps.id_estudante_origem,
        aes.nome_estudante;
  `);

  return result.map((item) => {
    let disciplinasParsed: DisciplinaAgrupada[] = [];

    if (typeof item.disciplinas === "string") {
      try {
        disciplinasParsed = JSON.parse(item.disciplinas);
      } catch (e) {
        console.error("Erro ao converter disciplinas de JSON:", e);
        disciplinasParsed = [];
      }
    } else if (Array.isArray(item.disciplinas)) {
      disciplinasParsed = item.disciplinas;
    }

    return {
      id_estudante_origem: Number(item.id_estudante_origem),
      nome_estudante: String(item.nome_estudante ?? ""),
      disciplinas: disciplinasParsed,
    };
  });
}

// 1. Envia os dados mantendo a alteração do card para verde em tempo real
export async function sincronizarDadosComServidor(
  onItemSuccess?: (item: any) => void,
) {
  // ─── 1. Recupera as respostas do SQLite ─────────────────

  const dadosParaSincronizar = await db.getAllAsync<any>(`
    SELECT DISTINCT
      asm.id_avaliacao_saed_mob,
      asm.id_avaliacao_saed,
      asm.id_anoletivo,
      asm.id_cliente,
      aes.id_serie,
      arps.id_estudante_origem,
      arps.id_disciplina,
      arps.id_questao,
      arps.is_marcada AS id_marcada,
      arps.is_correta AS id_correta
    FROM avaliacao_saed_mob asm
    INNER JOIN aluno_respostas_prova_saed arps
      ON arps.id_avaliacao_saed_mob = asm.id_avaliacao_saed_mob
    LEFT JOIN ava_estudante_saed aes
      ON aes.id_estudante_origem = arps.id_estudante_origem
    ORDER BY
      asm.id_avaliacao_saed_mob ASC,
      arps.id_estudante_origem ASC,
      arps.id_disciplina ASC,
      arps.id_questao ASC
  `);

  if (!dadosParaSincronizar.length) {
    return {
      success: false,
      totalEnviados: 0,
      totalImagensEnviadas: 0,
      message: "Nenhum dado para enviar.",
    };
  }

  // ─── 2. Recupera as imagens pendentes ───────────────────

  const provasPendentes = await obterPendentesServidor();

  type ProvaPendente = (typeof provasPendentes)[number];

  const mapaProvas = new Map<string, ProvaPendente[]>();

  const gerarChave = (
    idAvaliacao: number,
    idEstudante: number,
    idDisciplina: number,
  ) => `${idAvaliacao}_${idEstudante}_${idDisciplina}`;

  for (const prova of provasPendentes) {
    try {
      let qr = JSON.parse(prova.qr_code);

      if (typeof qr === "string") {
        qr = JSON.parse(qr);
      }

      const idEstudante = Number(qr.ieo ?? qr.id_estudante_origem);

      const idDisciplina = Number(prova.id_disciplina);

      if (
        !Number.isSafeInteger(idEstudante) ||
        idEstudante <= 0 ||
        !Number.isSafeInteger(idDisciplina) ||
        idDisciplina <= 0 ||
        !prova.id_prova_sync
      ) {
        throw new Error("Dados da prova inválidos.");
      }

      const chave = gerarChave(
        prova.id_avaliacao_saed_mob,
        idEstudante,
        idDisciplina,
      );

      const provas = mapaProvas.get(chave) ?? [];

      provas.push(prova);

      mapaProvas.set(chave, provas);
    } catch (error) {
      console.error(
        "[Sincronização] Erro ao identificar prova:",
        prova.id_prova_sync,
        error,
      );
    }
  }

  // ─── 3. Agrupa as respostas por gabarito ────────────────

  const grupos = new Map<string, any[]>();

  for (const item of dadosParaSincronizar) {
    const chave = gerarChave(
      item.id_avaliacao_saed_mob,
      item.id_estudante_origem,
      item.id_disciplina,
    );

    const respostas = grupos.get(chave) ?? [];

    respostas.push(item);

    grupos.set(chave, respostas);
  }

  const dataAtual = new Date().toISOString();

  let enviadosComSucesso = 0;
  let imagensEnviadas = 0;
  let provasSincronizadas = 0;

  console.log("========== INICIANDO SINCRONIZAÇÃO ==========");
  console.log("Total de respostas:", dadosParaSincronizar.length);
  console.log("Total de imagens pendentes:", provasPendentes.length);
  console.log("Total de grupos:", grupos.size);
  console.log("=============================================");

  // ─── 4. Sincroniza cada grupo ──────────────────────────

  for (const [chave, respostas] of grupos) {
    const provas = mapaProvas.get(chave) ?? [];

    // Não associa uma imagem arbitrariamente quando
    // existem vários gabaritos pendentes para o mesmo grupo.
    if (provas.length > 1) {
      console.warn("[Sincronização] Mais de uma imagem para o grupo:", chave);

      continue;
    }

    const prova = provas[0];

    let imagemBase64: string | null = null;
    let imagemEnviada = false;
    let respostasEnviadasGrupo = 0;

    try {
      // Converte somente uma vez por gabarito
      if (prova) {
        imagemBase64 = await converterImagemBase64(prova.arq_prova);

        console.log("========== IMAGEM LOCALIZADA ==========");
        console.log("ID da prova:", prova.id_prova_sync);
        console.log("Disciplina:", prova.id_disciplina);
        console.log("Caminho:", prova.arq_prova);
        console.log("Tamanho Base64:", imagemBase64.length);
        console.log("=======================================");
      }
    } catch (error) {
      console.error("[Sincronização] Erro ao converter imagem:", error);

      // Preserva as respostas e a imagem para nova tentativa
      continue;
    }

    // ─── 5. Envia as respostas individualmente ───────────

    for (const item of respostas) {
      try {
        // Envia a imagem somente enquanto não houver
        // confirmação do servidor.
        const enviarImagem = imagemBase64 !== null && !imagemEnviada;

        const retorno = await inserirRespostasAunos({
          id_avaliacao_saed: item.id_avaliacao_saed,
          id_anoletivo: item.id_anoletivo,
          id_cliente: item.id_cliente,
          id_serie: item.id_serie,
          id_estudante_origem: item.id_estudante_origem,
          id_disciplina: item.id_disciplina,
          id_questao: item.id_questao,
          id_marcada: item.id_marcada ?? null,
          id_correta: item.id_correta ?? null,

          imagem_base64: enviarImagem ? imagemBase64 : null,

          data_sincronizacao: dataAtual,
        });

        // Valida o retorno do PHP
        if (retorno?.erro !== false) {
          throw new Error(retorno?.mensagem ?? "Erro ao sincronizar resposta.");
        }

        // Confirma o recebimento da imagem
        if (enviarImagem) {
          if (retorno.imagem_sincronizada !== true) {
            throw new Error(
              "O servidor não confirmou o recebimento da imagem.",
            );
          }

          imagemEnviada = true;
          imagensEnviadas++;

          // Libera a string Base64 da memória
          imagemBase64 = null;

          console.log(
            "[Sincronização] Imagem enviada com sucesso:",
            prova?.id_prova_sync,
          );
        }

        enviadosComSucesso++;
        respostasEnviadasGrupo++;

        console.log("[Sincronização] Resposta enviada:", item.id_questao);
      } catch (error) {
        console.error(
          "[Sincronização] Erro ao enviar resposta:",
          item.id_questao,
          error,
        );

        // Interrompe este grupo em caso de falha
        break;
      }
    }

    // ─── 6. Confirma a sincronização do gabarito ──────────

    const todasRespostasEnviadas = respostasEnviadasGrupo === respostas.length;

    if (!todasRespostasEnviadas) {
      console.warn("[Sincronização] Grupo parcialmente sincronizado:", chave);

      continue;
    }

    if (prova?.id_prova_sync) {
      if (!imagemEnviada) {
        console.warn(
          "[Sincronização] Imagem não confirmada:",
          prova.id_prova_sync,
        );

        continue;
      }

      try {
        await marcarSincronizadoServidor(prova.id_prova_sync);

        provasSincronizadas++;

        console.log("========== PROVA SINCRONIZADA ==========");
        console.log("ID da prova:", prova.id_prova_sync);
        console.log("Disciplina:", prova.id_disciplina);
        console.log("Respostas enviadas:", respostasEnviadasGrupo);
        console.log("sincronizado_servidor: 1");
        console.log("=======================================");
      } catch (error) {
        console.error("[Sincronização] Erro ao atualizar status local:", error);

        continue;
      }
    }

    // Executa os callbacks somente após concluir o grupo
    if (onItemSuccess) {
      for (const item of respostas) {
        try {
          await onItemSuccess(item);
        } catch (error) {
          console.error("[Sincronização] Erro no callback:", error);
        }
      }
    }
  }

  // ─── 7. Resultado final ─────────────────────────────────

  const provasAindaPendentes = await obterPendentesServidor();

  const sucessoCompleto =
    enviadosComSucesso === dadosParaSincronizar.length &&
    provasAindaPendentes.length === 0;

  console.log("========== SINCRONIZAÇÃO FINALIZADA ==========");
  console.log("Respostas enviadas:", enviadosComSucesso);
  console.log("Imagens enviadas:", imagensEnviadas);
  console.log("Provas sincronizadas:", provasSincronizadas);
  console.log("Imagens pendentes:", provasAindaPendentes.length);
  console.log("==============================================");

  return {
    success: enviadosComSucesso > 0,
    sucessoCompleto,
    totalEnviados: enviadosComSucesso,
    totalImagensEnviadas: imagensEnviadas,
    totalProvasSincronizadas: provasSincronizadas,
    totalImagensPendentes: provasAindaPendentes.length,

    message:
      `${enviadosComSucesso} de ` +
      `${dadosParaSincronizar.length} respostas sincronizadas. ` +
      `${imagensEnviadas} imagem(ns) enviada(s).`,
  };
}
// 2. Função responsável por deletar os registros da tabela do SQLite
export async function limparRespostasLocais() {
  await db.runAsync(`DELETE FROM aluno_respostas_prova_saed`);
}

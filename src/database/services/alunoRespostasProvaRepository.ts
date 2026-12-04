import { db } from "../database";

import {
  compararTodasDisciplinas,
  type AvaliacaoSQLite,
  type DisciplinaIA,
} from "@/src/features/leitor-gabarito/services/compararGabarito";

interface SalvarRespostasParams {
  idEstudanteOrigem: number;
  idAvaliacaoSaed: number;
  avaliacaoSQLite: AvaliacaoSQLite;
  disciplinasIA: DisciplinaIA[];
}

const LETRAS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

// ─── Identificação das alternativas ────────────────────

function obterIndiceAlternativa(resposta: string): number {
  const letra = resposta.trim().toUpperCase();

  if (letra.length !== 1) {
    return -1;
  }

  return LETRAS.indexOf(letra);
}

// ─── Salvar respostas do estudante ──────────────────────

export async function salvarRespostasAluno({
  idEstudanteOrigem,
  idAvaliacaoSaed,
  avaliacaoSQLite,
  disciplinasIA,
}: SalvarRespostasParams): Promise<number> {
  // ─── Validações iniciais ─────────────────────────────

  if (
    !Number.isSafeInteger(idEstudanteOrigem) ||
    idEstudanteOrigem <= 0
  ) {
    throw new Error("ID do estudante inválido.");
  }

  if (
    !Number.isSafeInteger(idAvaliacaoSaed) ||
    idAvaliacaoSaed <= 0
  ) {
    throw new Error("ID da avaliação inválido.");
  }

  if (
    Number(avaliacaoSQLite.id_avaliacao_saed) !==
    idAvaliacaoSaed
  ) {
    throw new Error(
      "A avaliação do SQLite não corresponde à avaliação selecionada.",
    );
  }

  const idAvaliacaoLocal = Number(
    avaliacaoSQLite.id_avaliacao_saed_mob,
  );

  if (
    !Number.isSafeInteger(idAvaliacaoLocal) ||
    idAvaliacaoLocal <= 0
  ) {
    throw new Error("ID local da avaliação inválido.");
  }

  if (
    !Array.isArray(avaliacaoSQLite.disciplina) ||
    avaliacaoSQLite.disciplina.length === 0
  ) {
    throw new Error(
      "A avaliação não possui disciplinas válidas.",
    );
  }

  if (
    !Array.isArray(disciplinasIA) ||
    disciplinasIA.length === 0
  ) {
    throw new Error(
      "Nenhuma disciplina retornada pela IA.",
    );
  }

  // ─── Validação da correção ───────────────────────────

  const correcao = compararTodasDisciplinas(
    avaliacaoSQLite,
    disciplinasIA,
  );

  if (
    correcao.disciplinas.length !== disciplinasIA.length
  ) {
    throw new Error(
      "Quantidade de disciplinas divergente.",
    );
  }

  if (correcao.total_inconsistentes > 0) {
    throw new Error(
      `Foram encontradas ${correcao.total_inconsistentes} questões inconsistentes.`,
    );
  }

  if (correcao.total_questoes === 0) {
    throw new Error(
      "Nenhuma questão disponível para gravação.",
    );
  }

  // ─── Preparação da gravação ──────────────────────────

  let totalSalvo = 0;

  const disciplinasSalvas: {
    id_disciplina: number;
    disciplina: string;
    total_respostas: number;
  }[] = [];

  console.log(
    "========== SALVANDO RESPOSTAS ==========",
  );

  console.log("Estudante:", idEstudanteOrigem);
  console.log("Avaliação original:", idAvaliacaoSaed);
  console.log("Avaliação local:", idAvaliacaoLocal);

  console.log(
    "Disciplinas recebidas:",
    disciplinasIA.length,
  );

  // ─── Transação SQLite ───────────────────────────────

  try {
    await db.withExclusiveTransactionAsync(async (tx) => {
      // Percorre somente as disciplinas corrigidas.
      for (const resultadoDisciplina of correcao.disciplinas) {
        const idDisciplina = Number(
          resultadoDisciplina.id_disciplina,
        );

        const disciplinaSQLite =
          avaliacaoSQLite.disciplina.find(
            (disciplina) =>
              Number(disciplina.id_disciplina) ===
              idDisciplina,
          );

        if (!disciplinaSQLite) {
          throw new Error(
            `Disciplina ${idDisciplina} não encontrada no SQLite.`,
          );
        }

        if (
          resultadoDisciplina.situacao !== "corrigida"
        ) {
          throw new Error(
            `Disciplina ${disciplinaSQLite.desc_disciplina} não corrigida.`,
          );
        }

        // Ordena as questões do menor ID para o maior.
        const questoesSQLite = [
          ...disciplinaSQLite.questoes,
        ].sort(
          (a, b) => a.id_questao - b.id_questao,
        );

        const questoesPorId = new Map(
          questoesSQLite.map((questao) => [
            Number(questao.id_questao),
            questao,
          ]),
        );

        let totalDisciplina = 0;

        // Percorre todas as questões corrigidas.
        for (const resultadoQuestao of resultadoDisciplina.questoes) {
          const questao = questoesPorId.get(
            Number(resultadoQuestao.id_questao),
          );

          if (!questao) {
            throw new Error(
              `Questão ${resultadoQuestao.id_questao} não encontrada no SQLite.`,
            );
          }

          // Ordena as alternativas do menor ID para o maior.
          const alternativas = [
            ...questao.alternativas,
          ].sort(
            (a, b) =>
              a.id_pergunta_alternativa -
              b.id_pergunta_alternativa,
          );

          const alternativasCorretas =
            alternativas.filter(
              (alternativa) =>
                Number(alternativa.esta_correto) === 1,
            );

          if (alternativasCorretas.length !== 1) {
            throw new Error(
              `Questão ${questao.id_questao} deve possuir exatamente uma alternativa correta.`,
            );
          }

          const idCorreta = Number(
            alternativasCorretas[0]
              .id_pergunta_alternativa,
          );

          let idMarcada: number | null = null;

          // Questões em branco permanecem com NULL.
          if (
            resultadoQuestao.resposta_aluno !== null
          ) {
            const indiceAlternativa =
              obterIndiceAlternativa(
                resultadoQuestao.resposta_aluno,
              );

            if (indiceAlternativa < 0) {
              throw new Error(
                `Resposta inválida na questão ${questao.id_questao}.`,
              );
            }

            const alternativaMarcada =
              alternativas[indiceAlternativa];

            if (!alternativaMarcada) {
              throw new Error(
                `Alternativa ${resultadoQuestao.resposta_aluno} não encontrada na questão ${questao.id_questao}.`,
              );
            }

            idMarcada = Number(
              alternativaMarcada.id_pergunta_alternativa,
            );

            if (
              !Number.isSafeInteger(idMarcada) ||
              idMarcada <= 0
            ) {
              throw new Error(
                `ID da alternativa marcada inválido na questão ${questao.id_questao}.`,
              );
            }
          }

          if (
            !Number.isSafeInteger(idCorreta) ||
            idCorreta <= 0
          ) {
            throw new Error(
              `ID da alternativa correta inválido na questão ${questao.id_questao}.`,
            );
          }

          // ─── Inserção ou atualização ─────────────────

          await tx.runAsync(
            `
            INSERT INTO aluno_respostas_prova_saed (
              id_estudante_origem,
              id_avaliacao_saed_mob,
              id_disciplina,
              id_questao,
              is_marcada,
              is_correta
            )
            VALUES (?, ?, ?, ?, ?, ?)

            ON CONFLICT (
              id_estudante_origem,
              id_avaliacao_saed_mob,
              id_disciplina,
              id_questao
            )
            DO UPDATE SET
              is_marcada = excluded.is_marcada,
              is_correta = excluded.is_correta
            `,
            [
              idEstudanteOrigem,
              idAvaliacaoLocal,
              idDisciplina,
              questao.id_questao,
              idMarcada,
              idCorreta,
            ],
          );

          totalSalvo++;
          totalDisciplina++;

          console.log(
            "[Gabarito] Questão processada:",
            {
              id_disciplina: idDisciplina,

              disciplina:
                disciplinaSQLite.desc_disciplina,

              numero_questao:
                resultadoQuestao.numero_questao,

              id_questao: questao.id_questao,

              resposta_aluno:
                resultadoQuestao.resposta_aluno,

              resposta_correta:
                resultadoQuestao.resposta_correta,

              is_marcada: idMarcada,

              is_correta: idCorreta,

              acertou:
                idMarcada !== null &&
                idMarcada === idCorreta,

              situacao: resultadoQuestao.situacao,
            },
          );
        }

        disciplinasSalvas.push({
          id_disciplina: idDisciplina,

          disciplina:
            disciplinaSQLite.desc_disciplina,

          total_respostas: totalDisciplina,
        });
      }

      if (totalSalvo !== correcao.total_questoes) {
        throw new Error(
          "Quantidade de respostas gravadas divergente.",
        );
      }
    });
  } catch (error) {
    console.error(
      "[Gabarito] Transação revertida:",
      error,
    );

    throw error;
  }

  // ─── Resultado da gravação ──────────────────────────

  console.log(
    "========== RESPOSTAS SALVAS ==========",
  );

  console.log("Estudante:", idEstudanteOrigem);
  console.log("Avaliação original:", idAvaliacaoSaed);
  console.log("Avaliação local:", idAvaliacaoLocal);

  console.log(
    "Total de disciplinas:",
    disciplinasSalvas.length,
  );

  console.log(
    "Disciplinas salvas:",
    JSON.stringify(disciplinasSalvas, null, 2),
  );

  console.log("Total de respostas:", totalSalvo);

  console.log("======================================");

  return totalSalvo;
}
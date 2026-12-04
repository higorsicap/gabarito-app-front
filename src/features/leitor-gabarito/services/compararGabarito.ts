export type Alternativa = {
  id_pergunta_alternativa: number;
  esta_correto: number;
};

export type QuestaoSQLite = {
  id_questao: number;
  alternativas: Alternativa[];
};

export type DisciplinaSQLite = {
  id_disciplina: number;
  desc_disciplina: string;
  questoes: QuestaoSQLite[];
};

export type AvaliacaoSQLite = {
  id_avaliacao_saed_mob: number;
  id_avaliacao_saed: number;
  descricao_avaliacao: string;
  disciplina: DisciplinaSQLite[];
};

export type QuestaoIA = {
  questao: string;
  resposta: string | null;
};

export type DisciplinaIA = {
  identificador: string;
  disciplina: string;
  questoes: QuestaoIA[];
};

export type ResultadoQuestao = {
  numero_questao: number;
  id_questao: number;
  resposta_aluno: string | null;
  resposta_correta: string | null;
  acertou: boolean;
  situacao:
    | "acertou"
    | "errou"
    | "em_branco"
    | "inconsistente";
};

export type ResultadoDisciplina = {
  id_disciplina: number;
  desc_disciplina: string;
  situacao: "corrigida" | "disciplina_nao_encontrada";
  total_questoes: number;
  acertos: number;
  erros: number;
  em_branco: number;
  inconsistentes: number;
  questoes: ResultadoQuestao[];
};

export type ResultadoCorrecao = {
  id_avaliacao_saed_mob: number;
  id_avaliacao_saed: number;
  total_questoes: number;
  total_acertos: number;
  total_erros: number;
  total_em_branco: number;
  total_inconsistentes: number;
  percentual_acertos: number | null;
  disciplinas: ResultadoDisciplina[];
};

const LETRAS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

// ─── Normalização ─────────────────────────────────────

function normalizarNome(nome: string): string {
  return nome
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ");
}

// ─── Identificação da disciplina ───────────────────────

function identificarDisciplina(
  avaliacaoSQLite: AvaliacaoSQLite,
  disciplinaIA: DisciplinaIA,
): DisciplinaSQLite {
  const idDisciplina = Number(disciplinaIA.identificador);

  if (
    !Number.isSafeInteger(idDisciplina) ||
    idDisciplina <= 0
  ) {
    throw new Error(
      `Identificador inválido para a disciplina: ${disciplinaIA.disciplina}`,
    );
  }

  const disciplinas = avaliacaoSQLite.disciplina.filter(
    (disciplina) =>
      Number(disciplina.id_disciplina) === idDisciplina,
  );

  if (disciplinas.length !== 1) {
    throw new Error(
      `Disciplina ${idDisciplina} sem correspondência única no SQLite.`,
    );
  }

  const disciplinaSQLite = disciplinas[0];

  if (
    typeof disciplinaIA.disciplina !== "string" ||
    !disciplinaIA.disciplina.trim()
  ) {
    throw new Error(
      `Nome inválido para a disciplina ${idDisciplina}.`,
    );
  }

  if (
    normalizarNome(disciplinaIA.disciplina) !==
    normalizarNome(disciplinaSQLite.desc_disciplina)
  ) {
    throw new Error(
      `Nome da disciplina divergente. ` +
        `IA: ${disciplinaIA.disciplina}. ` +
        `SQLite: ${disciplinaSQLite.desc_disciplina}.`,
    );
  }

  return disciplinaSQLite;
}

// ─── Correção individual da disciplina ─────────────────

export function compararGabarito(
  disciplinaSQLite: DisciplinaSQLite,
  disciplinaIA: DisciplinaIA,
): ResultadoQuestao[] {
  const questoesSQLite = [
    ...disciplinaSQLite.questoes,
  ].sort(
    (a, b) => a.id_questao - b.id_questao,
  );

  if (questoesSQLite.length === 0) {
    throw new Error(
      `Nenhuma questão cadastrada para ${disciplinaSQLite.desc_disciplina}.`,
    );
  }

  const idsQuestoes = questoesSQLite.map(
    (questao) => Number(questao.id_questao),
  );

  if (
    new Set(idsQuestoes).size !== idsQuestoes.length
  ) {
    throw new Error(
      `Questões duplicadas no SQLite: ${disciplinaSQLite.desc_disciplina}.`,
    );
  }

  if (!Array.isArray(disciplinaIA.questoes)) {
    throw new Error(
      `Questões inválidas no retorno da IA: ${disciplinaIA.disciplina}.`,
    );
  }

  const respostasIA = new Map<number, string | null>();

  // Organiza as respostas retornadas pela IA
  for (const questao of disciplinaIA.questoes) {
    const numero = Number(questao.questao);

    if (
      !Number.isSafeInteger(numero) ||
      numero <= 0 ||
      numero > questoesSQLite.length
    ) {
      throw new Error(
        `Número de questão inválido: ${questao.questao}. ` +
          `Disciplina: ${disciplinaIA.disciplina}.`,
      );
    }

    if (respostasIA.has(numero)) {
      throw new Error(
        `Questão ${numero} duplicada no retorno da IA. ` +
          `Disciplina: ${disciplinaIA.disciplina}.`,
      );
    }

    if (
      questao.resposta !== null &&
      typeof questao.resposta !== "string"
    ) {
      throw new Error(
        `Resposta inválida na questão ${numero}.`,
      );
    }

    const resposta =
      questao.resposta === null
        ? null
        : questao.resposta.trim().toUpperCase() || null;

    respostasIA.set(numero, resposta);
  }

  // Compara as respostas com o gabarito do SQLite
  return questoesSQLite.map((questao, indice) => {
    const numeroQuestao = indice + 1;

    const alternativas = [
      ...questao.alternativas,
    ].sort(
      (a, b) =>
        a.id_pergunta_alternativa -
        b.id_pergunta_alternativa,
    );

    const idsAlternativas = alternativas.map(
      (alternativa) =>
        Number(alternativa.id_pergunta_alternativa),
    );

    const alternativasInvalidas =
      alternativas.length === 0 ||
      alternativas.length > LETRAS.length ||
      new Set(idsAlternativas).size !==
        idsAlternativas.length;

    const alternativasComLetras = alternativas.map(
      (alternativa, indiceAlternativa) => ({
        ...alternativa,
        letra: LETRAS[indiceAlternativa],
      }),
    );

    const alternativasCorretas =
      alternativasComLetras.filter(
        (alternativa) =>
          Number(alternativa.esta_correto) === 1,
      );

    const respostaCorreta =
      !alternativasInvalidas &&
      alternativasCorretas.length === 1
        ? alternativasCorretas[0].letra ?? null
        : null;

    const questaoRetornada =
      respostasIA.has(numeroQuestao);

    const respostaAluno =
      respostasIA.get(numeroQuestao) ?? null;

    let situacao: ResultadoQuestao["situacao"];

    if (
      alternativasInvalidas ||
      respostaCorreta === null ||
      !questaoRetornada
    ) {
      situacao = "inconsistente";
    } else if (
      respostaAluno !== null &&
      !alternativasComLetras.some(
        (alternativa) =>
          alternativa.letra === respostaAluno,
      )
    ) {
      situacao = "inconsistente";
    } else if (respostaAluno === null) {
      situacao = "em_branco";
    } else if (respostaAluno === respostaCorreta) {
      situacao = "acertou";
    } else {
      situacao = "errou";
    }

    // Log detalhado para facilitar a identificação de erros
    if (situacao === "inconsistente") {
      console.warn(
        "[Gabarito] Questão inconsistente:",
        JSON.stringify(
          {
            id_disciplina:
              disciplinaSQLite.id_disciplina,

            disciplina:
              disciplinaSQLite.desc_disciplina,

            numero_questao: numeroQuestao,

            id_questao: questao.id_questao,

            resposta_aluno: respostaAluno,

            resposta_correta: respostaCorreta,

            questao_retornada_pela_ia:
              questaoRetornada,

            total_alternativas:
              alternativas.length,

            total_alternativas_corretas:
              alternativasCorretas.length,

            alternativas: alternativasComLetras,
          },
          null,
          2,
        ),
      );
    }

    return {
      numero_questao: numeroQuestao,
      id_questao: questao.id_questao,
      resposta_aluno: respostaAluno,
      resposta_correta: respostaCorreta,
      acertou: situacao === "acertou",
      situacao,
    };
  });
}

// ─── Correção multidisciplinar ─────────────────────────

export function compararTodasDisciplinas(
  avaliacaoSQLite: AvaliacaoSQLite,
  disciplinasIA: DisciplinaIA[],
): ResultadoCorrecao {
  if (
    !Array.isArray(disciplinasIA) ||
    disciplinasIA.length === 0
  ) {
    throw new Error(
      "Nenhuma disciplina retornada pela IA.",
    );
  }

  const disciplinas: ResultadoDisciplina[] = [];

  const disciplinasProcessadas = new Set<number>();

  console.log(
    "========== CORREÇÃO MULTIDISCIPLINAR ==========",
  );

  console.log(
    "Disciplinas cadastradas:",
    avaliacaoSQLite.disciplina.length,
  );

  console.log(
    "Disciplinas retornadas pela IA:",
    disciplinasIA.length,
  );

  // Percorre somente as disciplinas presentes na imagem
  for (const disciplinaIA of disciplinasIA) {
    const disciplinaSQLite = identificarDisciplina(
      avaliacaoSQLite,
      disciplinaIA,
    );

    const idDisciplina = Number(
      disciplinaSQLite.id_disciplina,
    );

    if (disciplinasProcessadas.has(idDisciplina)) {
      throw new Error(
        `Disciplina duplicada no gabarito: ${disciplinaSQLite.desc_disciplina}.`,
      );
    }

    disciplinasProcessadas.add(idDisciplina);

    const questoes = compararGabarito(
      disciplinaSQLite,
      disciplinaIA,
    );

    const resultadoDisciplina: ResultadoDisciplina = {
      id_disciplina: idDisciplina,

      desc_disciplina:
        disciplinaSQLite.desc_disciplina,

      situacao: "corrigida",

      total_questoes: questoes.length,

      acertos: questoes.filter(
        (q) => q.situacao === "acertou",
      ).length,

      erros: questoes.filter(
        (q) => q.situacao === "errou",
      ).length,

      em_branco: questoes.filter(
        (q) => q.situacao === "em_branco",
      ).length,

      inconsistentes: questoes.filter(
        (q) => q.situacao === "inconsistente",
      ).length,

      questoes,
    };

    disciplinas.push(resultadoDisciplina);

    console.log(
      "[Gabarito] Disciplina processada:",
      {
        id_disciplina: idDisciplina,

        disciplina:
          resultadoDisciplina.desc_disciplina,

        total_questoes:
          resultadoDisciplina.total_questoes,

        acertos: resultadoDisciplina.acertos,

        erros: resultadoDisciplina.erros,

        em_branco: resultadoDisciplina.em_branco,

        inconsistentes:
          resultadoDisciplina.inconsistentes,
      },
    );
  }

  // Mantém as disciplinas ordenadas pelo ID
  disciplinas.sort(
    (a, b) => a.id_disciplina - b.id_disciplina,
  );

  // ─── Totalizadores ──────────────────────────────────

  const totalQuestoes = disciplinas.reduce(
    (total, disciplina) =>
      total + disciplina.total_questoes,
    0,
  );

  const totalAcertos = disciplinas.reduce(
    (total, disciplina) =>
      total + disciplina.acertos,
    0,
  );

  const totalErros = disciplinas.reduce(
    (total, disciplina) =>
      total + disciplina.erros,
    0,
  );

  const totalEmBranco = disciplinas.reduce(
    (total, disciplina) =>
      total + disciplina.em_branco,
    0,
  );

  const totalInconsistentes = disciplinas.reduce(
    (total, disciplina) =>
      total + disciplina.inconsistentes,
    0,
  );

  const percentualAcertos =
    totalQuestoes > 0 && totalInconsistentes === 0
      ? Number(
          (
            (totalAcertos / totalQuestoes) *
            100
          ).toFixed(2),
        )
      : null;

  const resultado: ResultadoCorrecao = {
    id_avaliacao_saed_mob:
      avaliacaoSQLite.id_avaliacao_saed_mob,

    id_avaliacao_saed:
      avaliacaoSQLite.id_avaliacao_saed,

    total_questoes: totalQuestoes,

    total_acertos: totalAcertos,

    total_erros: totalErros,

    total_em_branco: totalEmBranco,

    total_inconsistentes: totalInconsistentes,

    percentual_acertos: percentualAcertos,

    disciplinas,
  };

  console.log(
    "========== RESULTADO GERAL ==========",
  );

  console.log(
    JSON.stringify(
      {
        total_disciplinas: disciplinas.length,
        total_questoes: totalQuestoes,
        total_acertos: totalAcertos,
        total_erros: totalErros,
        total_em_branco: totalEmBranco,
        total_inconsistentes: totalInconsistentes,
        percentual_acertos: percentualAcertos,
      },
      null,
      2,
    ),
  );

  console.log(
    "=====================================",
  );

  return resultado;
}
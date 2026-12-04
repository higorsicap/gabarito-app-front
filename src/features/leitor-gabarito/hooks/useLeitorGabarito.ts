import { db } from "@/src/database/database";
import { useEffect, useRef, useState } from "react";
import { Alert, Animated } from "react-native";

import NetInfo from "@react-native-community/netinfo";
import DocumentScanner from "react-native-document-scanner-plugin";

import {
  contarPendentes,
  copiarImagemParaPermanente,
  obterPendentes,
  salvaGabarito,
  salvarProvaIndividual,
  type prova_sync_saed,
} from "@/src/database/services/leitorGabaritoRepository";

import { obterGabaritoAvaliacao } from "@/src/database/services/corrigirProvaRepository";

import { enviarUmaProva } from "../services/leitorGabaritoApi";

import {
  compararTodasDisciplinas,
  type ResultadoCorrecao,
} from "../services/compararGabarito";

import type {
  DadosQR,
  Etapa,
  ProgressoProcessamento,
  ProvaFila,
  RespostaAPI,
  ResultadoProcessado,
} from "../types/leitorGabarito.types";

import { salvarRespostasAluno } from "@/src/database/services/alunoRespostasProvaRepository";

// ─── QR Code ────────────────────────────────────────────────

function parsearQR(raw: string): DadosQR {
  try {
    let dados = JSON.parse(raw);

    if (typeof dados === "string") {
      dados = JSON.parse(dados);
    }

    if (dados === null || typeof dados !== "object" || Array.isArray(dados)) {
      throw new Error("QR Code inválido.");
    }

    const ias = Number(dados.ias ?? dados.id_avaliacao_saed);

    const ieo = Number(dados.ieo ?? dados.id_estudante_origem);

    if (!Number.isSafeInteger(ias) || ias <= 0) {
      throw new Error("ID da avaliação inválido.");
    }

    if (!Number.isSafeInteger(ieo) || ieo <= 0) {
      throw new Error("ID do estudante inválido.");
    }

    return {
      raw,
      ias,
      ieo,
      titulo: `Estudante ${ieo}`,
      descricao: `Avaliação ${ias}`,
    };
  } catch (error) {
    console.error("Erro ao interpretar QR Code:", error);

    return {
      raw,
      titulo: "QR Code inválido",
      descricao: raw,
    };
  }
}

// Recupera o ID original da avaliação presente no QR Code.

function obterIdAvaliacaoQR(raw: string): number | null {
  const dados = parsearQR(raw);

  return dados.ias ?? null;
}

// ─── Hook principal ────────────────────────────────────────

export default function useLeitorGabarito(idAvaliacao: number | null) {
  const [etapa, setEtapa] = useState<Etapa>("inicio");

  const [dadosQRAtual, setDadosQRAtual] = useState<DadosQR | null>(null);

  const [jaLeu, setJaLeu] = useState(false);

  const [fila, setFila] = useState<ProvaFila[]>([]);

  const [imagemPreview, setImagemPreview] = useState<string | null>(null);

  const [progresso, setProgresso] = useState<ProgressoProcessamento>({
    atual: 0,
    total: 0,
    itemAtual: "",
    imagemAtual: "",
  });

  const [resultados, setResultados] = useState<ResultadoProcessado[]>([]);

  const [correcoes, setCorrecoes] = useState<ResultadoCorrecao[]>([]);

  const proximoId = useRef(1);

  const [online, setOnline] = useState(true);
  const [pendentes, setPendentes] = useState(0);

  const [fadeAnim] = useState(() => new Animated.Value(1));

  // ─── Animação ───────────────────────────────────────────

  const fadeIn = () => {
    fadeAnim.setValue(0);

    Animated.timing(fadeAnim, {
      toValue: 1,
      duration: 350,
      useNativeDriver: true,
    }).start();
  };

  // ─── Rede e pendências ─────────────────────────────────

  const atualizarContadorPendentes = async () => {
    try {
      const total = await contarPendentes();
      setPendentes(total);
    } catch (error) {
      console.error("Erro ao contar provas pendentes:", error);
    }
  };

  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      const conectado =
        state.isConnected === true && state.isInternetReachable !== false;

      setOnline(conectado);
    });

    atualizarContadorPendentes();

    return () => unsubscribe();
  }, []);

  useEffect(() => {
    if (online) {
      atualizarContadorPendentes();
    }
  }, [online]);

  // Uma imagem física, um registro corrigido por disciplina.
  const marcarDisciplinasSincronizadas = async (idProva: number, ids: number[]) => {
    if (!ids.length) throw new Error("Nenhuma disciplina para vincular.");
    await db.withExclusiveTransactionAsync(async (tx) => {
      const atualizado = await tx.runAsync(
        "UPDATE prova_sync_saed SET id_disciplina = ?, sincronizado = 1 WHERE id_prova_sync = ? AND sincronizado = 0",
        [ids[0], idProva],
      );
      if (atualizado.changes !== 1) throw new Error("Registro pendente não encontrado.");
      for (const id of ids.slice(1)) {
        const inserido = await tx.runAsync(
          `INSERT INTO prova_sync_saed (id_avaliacao_saed_mob, id_disciplina, qr_code, arq_prova, data_sync, sincronizado, sincronizado_servidor)
           SELECT id_avaliacao_saed_mob, ?, qr_code, arq_prova, data_sync, 1, 0
           FROM prova_sync_saed WHERE id_prova_sync = ?`,
          [id, idProva],
        );
        if (inserido.changes !== 1) throw new Error("Não foi possível vincular a disciplina.");
      }
    });
  };

  // ─── Correção automática ───────────────────────────────

  const corrigirProva = async (
    retorno: RespostaAPI,
    qrCodeOriginal: string,
    idAvaliacaoSaed: number | null = idAvaliacao,
  ): Promise<{ resultado: ResultadoCorrecao; idsDisciplinas: number[] } | null> => {
    try {
      if (!retorno.sucesso || !retorno.dados?.cartao_respostas) {
        console.warn("Correção não realizada: retorno inválido da API.");
        return null;
      }

      if (
        idAvaliacaoSaed === null ||
        !Number.isSafeInteger(idAvaliacaoSaed) ||
        idAvaliacaoSaed <= 0
      ) {
        console.warn("ID da avaliação inválido.");
        return null;
      }

      // Utiliza o QR Code original lido pelo aplicativo.
      const dadosQR = parsearQR(qrCodeOriginal);

      const idAvaliacaoQR = Number(dadosQR.ias);
      console.log("========== VALIDANDO AVALIAÇÃO ==========");

      console.log("ID da avaliação selecionada:", idAvaliacaoSaed);

      console.log("ID da avaliação no QR Code:", idAvaliacaoQR);

      if (
        !Number.isSafeInteger(idAvaliacaoQR) ||
        idAvaliacaoQR !== idAvaliacaoSaed
      ) {
        console.warn(
          "Avaliação divergente!",
          "Selecionada:",
          idAvaliacaoSaed,
          "QR Code:",
          idAvaliacaoQR,
        );

        return null;
      }

      const avaliacaoSQLite = await obterGabaritoAvaliacao(idAvaliacaoSaed);

      if (!avaliacaoSQLite) {
        console.warn("Gabarito não encontrado no SQLite:", idAvaliacaoSaed);
        return null;
      }

      if (Number(avaliacaoSQLite.id_avaliacao_saed) !== idAvaliacaoQR) {
        console.warn("ID do SQLite divergente do QR Code.");
        return null;
      }

      const cartao = retorno.dados.cartao_respostas;

      if (!Array.isArray(cartao.gabaritos) || cartao.gabaritos.length === 0) {
        throw new Error("Nenhuma disciplina foi identificada no gabarito.");
      }

      const normalizar = (nome: string) => nome.normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "").trim().replace(/\s+/g, " ").toLowerCase();
      const idsDisciplinas: number[] = [];
      for (const gabarito of cartao.gabaritos) {
        const id = Number(gabarito.identificador);
        const disciplina = avaliacaoSQLite.disciplina.find(d => Number(d.id_disciplina) === id);
        if (!Number.isSafeInteger(id) || id <= 0 || !disciplina) {
          throw new Error(`Disciplina não encontrada no SQLite: ${gabarito.identificador}`);
        }
        if (typeof gabarito.disciplina !== "string" ||
            normalizar(gabarito.disciplina) !== normalizar(disciplina.desc_disciplina)) {
          throw new Error(`Nome da disciplina divergente: ${gabarito.disciplina}`);
        }
        if (idsDisciplinas.includes(id)) {
          throw new Error(`Disciplina duplicada: ${id}`);
        }
        idsDisciplinas.push(id);
      }
      console.log("[Gabarito] Disciplinas identificadas:", idsDisciplinas);

      const resultado = compararTodasDisciplinas(
        avaliacaoSQLite,
        cartao.gabaritos,
      );

      if (resultado.disciplinas.length !== idsDisciplinas.length || resultado.total_inconsistentes > 0) {
        console.error("[Gabarito] Correção inconsistente:", JSON.stringify(resultado));
        throw new Error("Gabarito inconsistente. Confira as alternativas cadastradas.");
      }

      // Identifica o estudante pelo QR Code
      const idEstudanteOrigem = Number(dadosQR.ieo);

      if (!Number.isSafeInteger(idEstudanteOrigem) || idEstudanteOrigem <= 0) {
        throw new Error("ID do estudante inválido no QR Code.");
      }

      // Salva as respostas corrigidas no SQLite
      const totalRespostasSalvas = await salvarRespostasAluno({
        idEstudanteOrigem,
        idAvaliacaoSaed,
        avaliacaoSQLite,
        disciplinasIA: cartao.gabaritos,
      });

      console.log("========== RESPOSTAS DO ALUNO ==========");
      console.log("Estudante:", idEstudanteOrigem);
      console.log("Avaliação:", idAvaliacaoSaed);
      console.log("Respostas salvas:", totalRespostasSalvas);
      console.log("=======================================");

      console.log(
        "========== RESULTADO DA CORREÇÃO ==========",
        JSON.stringify(
          {
            estudante: {
              id_estudante_origem: dadosQR.ieo,
            },
            avaliacao: {
              id_avaliacao_saed: avaliacaoSQLite.id_avaliacao_saed,

              id_avaliacao_saed_mob: avaliacaoSQLite.id_avaliacao_saed_mob,
            },
            correcao: resultado,
          },
          null,
          2,
        ),
        "============================================",
      );

      return { resultado, idsDisciplinas };
    } catch (error) {
      console.error("Erro ao corrigir gabarito:", error);
      throw error;
    }
  };

  // ─── Abrir scanner ─────────────────────────────────────

  const abrirScanner = async (_qr: DadosQR) => {
    try {
      const result = await DocumentScanner.scanDocument();

      if (!result?.scannedImages?.length) {
        Alert.alert(
          "Nenhum documento detectado",
          "Tente enquadrar melhor a folha.",
        );

        setJaLeu(false);
        return;
      }

      setImagemPreview(result.scannedImages[0]);

      fadeIn();
      setEtapa("preview");
    } catch (error: any) {
      console.error("Erro ao abrir scanner:", error);

      Alert.alert(
        "Erro",
        error?.message || error?.toString() || "Falha ao abrir o scanner.",
      );

      setJaLeu(false);
    }
  };

  const aoLerQR = ({ data }: { data: string }) => {
    if (jaLeu) return;

    setJaLeu(true);

    const qr = parsearQR(data);

    setDadosQRAtual(qr);

    abrirScanner(qr);
  };

  // ─── Fila de provas ────────────────────────────────────

  const confirmarEAdicionarMais = () => {
    if (!imagemPreview || !dadosQRAtual) return;

    setFila((prev) => [
      ...prev,
      {
        id: proximoId.current++,
        dadosQR: dadosQRAtual,
        imagemUri: imagemPreview,
      },
    ]);

    setImagemPreview(null);
    setDadosQRAtual(null);
    setJaLeu(false);
    setEtapa("qrcode");
  };

  const confirmarEProsseguir = () => {
    if (!imagemPreview || !dadosQRAtual) return;

    const filaFinal: ProvaFila[] = [
      ...fila,
      {
        id: proximoId.current++,
        dadosQR: dadosQRAtual,
        imagemUri: imagemPreview,
      },
    ];

    setFila(filaFinal);

    setImagemPreview(null);
    setDadosQRAtual(null);

    if (online) {
      void enviarTodas(filaFinal);
    } else {
      void salvarOffline(filaFinal);
    }
  };

  const removerDaFila = (id: number) => {
    setFila((prev) => prev.filter((p) => p.id !== id));
  };

  const enviarFilaAtual = () => {
    if (fila.length === 0) return;

    if (online) {
      void enviarTodas(fila);
    } else {
      void salvarOffline(fila);
    }
  };

  const refazer = () => {
    if (dadosQRAtual) {
      void abrirScanner(dadosQRAtual);
    }
  };

  // ─── Reiniciar ─────────────────────────────────────────

  const reiniciar = () => {
    setEtapa("inicio");
    setDadosQRAtual(null);
    setJaLeu(false);
    setFila([]);
    setImagemPreview(null);

    setProgresso({
      atual: 0,
      total: 0,
      itemAtual: "",
      imagemAtual: "",
    });

    setResultados([]);
    setCorrecoes([]);

    proximoId.current = 1;
  };

  // ─── Salvar offline ────────────────────────────────────

  const salvarOffline = async (filaParaSalvar: ProvaFila[]) => {
    try {
      if (
        idAvaliacao === null ||
        !Number.isSafeInteger(idAvaliacao) ||
        idAvaliacao <= 0
      ) {
        throw new Error("ID original da avaliação inválido.");
      }

      // O hook recebe id_avaliacao_saed.
      const avaliacaoSQLite = await obterGabaritoAvaliacao(idAvaliacao);

      if (!avaliacaoSQLite) {
        throw new Error("Avaliação não encontrada no SQLite.");
      }

      // O banco offline precisa do ID local.
      const idAvaliacaoLocal = avaliacaoSQLite.id_avaliacao_saed_mob;

      // Valida os QR Codes antes de salvar.
      for (const prova of filaParaSalvar) {
        const idQR = obterIdAvaliacaoQR(prova.dadosQR.raw);

        if (idQR !== idAvaliacao) {
          throw new Error("Existe uma prova com QR Code de outra avaliação.");
        }
      }

      const registros: prova_sync_saed[] = await Promise.all(
        filaParaSalvar.map(async (p) => ({
          id_avaliacao_saed_mob: idAvaliacaoLocal,
          id_disciplina: null,
          qr_code: p.dadosQR.raw,
          arq_prova: await copiarImagemParaPermanente(p.imagemUri),
          data_sync: new Date().toISOString(),
          sincronizado: 0,
          sincronizado_servidor: 0,
        })),
      );

      await salvaGabarito(registros);

      await atualizarContadorPendentes();

      Alert.alert(
        "Salvo offline",
        `${filaParaSalvar.length} prova${
          filaParaSalvar.length !== 1 ? "s" : ""
        } salva${
          filaParaSalvar.length !== 1 ? "s" : ""
        }. Serão enviadas quando a internet voltar.`,
        [
          {
            text: "OK",
            onPress: reiniciar,
          },
        ],
      );
    } catch (error) {
      console.error("Erro ao salvar provas offline:", error);

      Alert.alert(
        "Erro",
        error instanceof Error
          ? error.message
          : "Não foi possível salvar as provas localmente.",
      );
    }
  };

  // ─── Sincronizar pendentes ─────────────────────────────

  const sincronizarPendentes = async () => {
    try {
      const lista = await obterPendentes();

      if (lista.length === 0) {
        return;
      }

      setEtapa("sincronizando");

      setProgresso({
        atual: 0,
        total: lista.length,
        itemAtual: "",
        imagemAtual: "",
      });

      const novosResultados: ResultadoProcessado[] = [];
      const novasCorrecoes: ResultadoCorrecao[] = [];

      for (const prova of lista) {
        const dadosQR = parsearQR(prova.qr_code);

        const label = dadosQR.titulo ?? dadosQR.raw;

        setProgresso((prev) => ({
          ...prev,
          itemAtual: label,
          imagemAtual: prova.arq_prova,
        }));

        try {
          // Recupera o ID original do QR Code salvo.
          const idAvaliacaoSaed = obterIdAvaliacaoQR(prova.qr_code);

          if (idAvaliacaoSaed === null) {
            throw new Error("QR Code pendente sem ID de avaliação válido.");
          }

          const retorno = await enviarUmaProva(prova.arq_prova, prova.qr_code);

          const correcao = await corrigirProva(
            retorno,
            prova.qr_code,
            idAvaliacaoSaed,
          );

          if (!retorno.sucesso || !correcao) {
            throw new Error(
              retorno.mensagem ??
                "Não foi possível corrigir e salvar as respostas da prova.",
            );
          }

          if (!prova.id_prova_sync) {
            throw new Error("ID local da prova não encontrado.");
          }

          await marcarDisciplinasSincronizadas(prova.id_prova_sync, correcao.idsDisciplinas);

          novasCorrecoes.push(correcao.resultado);

          console.log("========== IMAGEM PRESERVADA ==========");
          console.log("ID da prova:", prova.id_prova_sync);
          console.log("Imagem:", prova.arq_prova);
          console.log("Aguardando sincronização com o servidor.");
          console.log("=======================================");

          novosResultados.push({
            id: prova.id_prova_sync ?? 0,
            dadosQR,
            retorno,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Erro desconhecido";

          console.error("Erro ao sincronizar prova:", msg);

          novosResultados.push({
            id: prova.id_prova_sync ?? 0,
            dadosQR,
            retorno: {
              sucesso: false,
              mensagem: msg,
            } as RespostaAPI,
          });
        }

        setProgresso((prev) => ({
          ...prev,
          atual: prev.atual + 1,
          itemAtual: "",
          imagemAtual: "",
        }));
      }

      await atualizarContadorPendentes();

      setResultados(novosResultados);
      setCorrecoes(novasCorrecoes);

      fadeIn();
      setEtapa("sucesso");
    } catch (error) {
      console.error("Erro ao sincronizar pendentes:", error);

      Alert.alert("Erro", "Não foi possível iniciar a sincronização.");

      setEtapa("inicio");
    }
  };

  // ─── Enviar provas online ──────────────────────────────

  const enviarTodas = async (filaParaEnviar: ProvaFila[]) => {
    setEtapa("enviando");

    setProgresso({
      atual: 0,
      total: filaParaEnviar.length,
      itemAtual: "",
      imagemAtual: "",
    });

    const novosResultados: ResultadoProcessado[] = [];
    const novasCorrecoes: ResultadoCorrecao[] = [];

    for (const prova of filaParaEnviar) {
      const label = prova.dadosQR.titulo ?? prova.dadosQR.raw;

      setProgresso((prev) => ({
        ...prev,
        itemAtual: label,
        imagemAtual: prova.imagemUri,
      }));

      try {
        // 1. Valida o QR Code
        const idQR = obterIdAvaliacaoQR(prova.dadosQR.raw);

        if (idAvaliacao === null || idQR !== idAvaliacao) {
          throw new Error("O QR Code não pertence à avaliação selecionada.");
        }

        // 2. Busca a avaliação no SQLite
        const avaliacaoSQLite = await obterGabaritoAvaliacao(idAvaliacao);

        if (!avaliacaoSQLite) {
          throw new Error("Avaliação não encontrada no SQLite.");
        }

        // 3. Salva a imagem permanentemente
        const caminhoImagem = await copiarImagemParaPermanente(prova.imagemUri);

        // 4. Registra a prova antes do envio
        const idProvaSync = await salvarProvaIndividual({
          id_avaliacao_saed_mob: avaliacaoSQLite.id_avaliacao_saed_mob,
          id_disciplina: null,

          qr_code: prova.dadosQR.raw,

          arq_prova: caminhoImagem,

          data_sync: new Date().toISOString(),

          sincronizado: 0,

          sincronizado_servidor: 0,
        });

        console.log("========== PROVA SALVA LOCALMENTE ==========");
        console.log("ID da prova:", idProvaSync);
        console.log("QR Code:", prova.dadosQR.raw);
        console.log("Imagem:", caminhoImagem);
        console.log("==========================================");

        // 5. Envia a imagem permanente para a IA
        const retorno = await enviarUmaProva(caminhoImagem, prova.dadosQR.raw);

        // 6. Corrige e salva as respostas no SQLite
        const correcao = await corrigirProva(
          retorno,
          prova.dadosQR.raw,
          idAvaliacao,
        );

        if (!retorno.sucesso || !correcao) {
          throw new Error(
            retorno.mensagem ?? "Não foi possível corrigir e salvar a prova.",
          );
        }

        // 7. Marca como corrigida, sem apagar a imagem
        await marcarDisciplinasSincronizadas(idProvaSync, correcao.idsDisciplinas);

        novasCorrecoes.push(correcao.resultado);

        console.log("========== PROVA CORRIGIDA ==========");
        console.log("ID da prova:", idProvaSync);
        console.log("Imagem:", caminhoImagem);
        console.log("sincronizado: 1");
        console.log("sincronizado_servidor: 0");
        console.log("=====================================");

        novosResultados.push({
          id: prova.id,
          dadosQR: prova.dadosQR,
          retorno,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Erro desconhecido";

        console.error("Erro ao enviar prova:", msg);

        novosResultados.push({
          id: prova.id,
          dadosQR: prova.dadosQR,
          retorno: {
            sucesso: false,
            mensagem: msg,
          } as RespostaAPI,
        });
      }

      setProgresso((prev) => ({
        ...prev,
        atual: prev.atual + 1,
        itemAtual: "",
        imagemAtual: "",
      }));
    }

    await atualizarContadorPendentes();

    setResultados(novosResultados);
    setCorrecoes(novasCorrecoes);

    fadeIn();
    setEtapa("sucesso");
  };

  // ─── Retorno para a tela ───────────────────────────────

  return {
    etapa,
    dadosQRAtual,
    jaLeu,
    fila,
    imagemPreview,
    progresso,
    resultados,
    correcoes,
    online,
    pendentes,
    fadeAnim,

    iniciarLeitura: () => setEtapa("qrcode"),

    aoLerQR,
    sincronizarPendentes,
    enviarFilaAtual,
    removerDaFila,
    refazer,
    confirmarEAdicionarMais,
    confirmarEProsseguir,
    reiniciar,
  };
}
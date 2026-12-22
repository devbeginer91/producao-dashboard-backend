const express = require('express');
const cors = require('cors');
const nodemailer = require('nodemailer');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const path = require('path');
const AdmZip = require('adm-zip');
const { Pool } = require('pg');
const webpush = require('web-push');
const { parseChicoteWorkbook } = require('./importParser');
require('dotenv').config();
const { gerarToken, exigirAuth } = require('./auth');
const empresaConfig = require('./empresaConfig');
const app = express();
const PORT = process.env.PORT || 5000;

// Push notifications (sino do PCP/admin também como notificação nativa no celular).
// Sem as chaves VAPID configuradas (ex: ambiente local sem .env), o envio simplesmente
// não acontece — o resto do app funciona normalmente.
const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:dca@dcachicoteseletricos.com.br',
    VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY
  );
}
const upload = multer({ storage: multer.memoryStorage() });
const uploadZip = multer({ storage: multer.memoryStorage(), limits: { fileSize: 300 * 1024 * 1024 } });
const uploadDesenhos = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

const MIME_POR_EXTENSAO = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  dwg: 'application/acad',
  dxf: 'application/dxf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

const formatDateToLocalISO = (date, context = 'unknown') => {
  const d = date ? new Date(date) : new Date();
  if (isNaN(d.getTime()) || (typeof date === 'string' && date.includes('undefined'))) {
    return new Date().toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' }).slice(0, 19);
  }
  return d.toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' }).slice(0, 19);
};

const calcularTempo = (inicio, fim = formatDateToLocalISO(new Date())) => {
  const inicioDate = new Date(inicio);
  const fimDate = new Date(fim);
  if (isNaN(inicioDate) || isNaN(fimDate)) {
    return 0;
  }
  const diffMs = fimDate - inicioDate;
  return diffMs < 0 ? 0 : Math.round(diffMs / (1000 * 60));
};

// Como calcularTempo, mas em segundos — usado pelo cronômetro de execução de
// etapa, onde arredondar pra minuto inteiro perde precisão demais.
const calcularTempoSegundos = (inicio, fim = formatDateToLocalISO(new Date())) => {
  const inicioDate = new Date(inicio);
  const fimDate = new Date(fim);
  if (isNaN(inicioDate) || isNaN(fimDate)) {
    return 0;
  }
  const diffMs = fimDate - inicioDate;
  return diffMs < 0 ? 0 : Math.round(diffMs / 1000);
};

// Registro dos trechos de trabalho (execucoes_trechos). Best-effort de propósito: um erro aqui
// só vai pro log, nunca impede o colaborador de iniciar/pausar/retomar/concluir.
const abrirTrechos = async (execucaoIds, inicio) => {
  const ids = execucaoIds.filter(Boolean);
  if (ids.length === 0) return;
  try {
    await db.run('UPDATE execucoes_trechos SET fim = $2 WHERE execucao_id = ANY($1::int[]) AND fim IS NULL', [ids, inicio]);
    for (const id of ids) {
      await db.run('INSERT INTO execucoes_trechos (execucao_id, inicio) VALUES ($1, $2)', [id, inicio]);
    }
  } catch (error) {
    console.error('Erro ao registrar início de trecho de execução:', error.message);
  }
};

const fecharTrechos = async (execucaoIds, fim) => {
  const ids = execucaoIds.filter(Boolean);
  if (ids.length === 0) return;
  try {
    await db.run('UPDATE execucoes_trechos SET fim = $2 WHERE execucao_id = ANY($1::int[]) AND fim IS NULL', [ids, fim]);
  } catch (error) {
    console.error('Erro ao registrar fim de trecho de execução:', error.message);
  }
};

app.use((req, res, next) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://producao-dashboard-backend.onrender.com ws://producao-dashboard-frontend.onrender.com"
  );
  next();
});

app.use(cors({
  origin: ['https://producao-dashboard-frontend.onrender.com', 'http://localhost:3000'],
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json());

app.get('/', (req, res) => {
  res.send('Backend ativo.');
});

app.use((req, res, next) => {
  next();
});

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL must be set in the environment');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

pool.connect((err) => {
  if (err) {
    console.error('Erro ao conectar ao PostgreSQL:', err.message);
    process.exit(1);
  } else {
    initializeDatabase()
      .then(() => empresaConfig.iniciar(db, { valoresIniciais: require('./empresaConfigInicial') }))
      .catch((e) => console.error('Erro ao iniciar configuração da empresa:', e.message));
  }
});

const db = {
  run: (sql, params = []) => {
    return new Promise((resolve, reject) => {
      pool.query(sql, params, (err, result) => {
        if (err) reject(err);
        else resolve({ lastID: result.rows[0]?.id, changes: result.rowCount });
      });
    });
  },
  get: (sql, params = []) => {
    return new Promise((resolve, reject) => {
      pool.query(sql, params, (err, result) => {
        if (err) reject(err);
        else resolve(result.rows[0]);
      });
    });
  },
  all: (sql, params = []) => {
    return new Promise((resolve, reject) => {
      pool.query(sql, params, (err, result) => {
        if (err) reject(err);
        else resolve(result.rows);
      });
    });
  }
};

const initializeDatabase = async () => {
  try {
    await db.run(`
      CREATE TABLE IF NOT EXISTS pedidos (
        id SERIAL PRIMARY KEY,
        empresa TEXT NOT NULL,
        numeroOS TEXT NOT NULL,
        dataEntrada TEXT NOT NULL,
        previsaoEntrega TEXT NOT NULL,
        responsavel TEXT,
        status TEXT NOT NULL,
        inicio TEXT NOT NULL,
        tempo FLOAT DEFAULT 0,
        peso FLOAT,
        volume FLOAT,
        dataConclusao TEXT,
        pausado INTEGER DEFAULT 0,
        tempoPausado FLOAT DEFAULT 0,
        dataPausada TEXT,
        dataInicioPausa TEXT
      )
    `);

    await db.run(`
      CREATE TABLE IF NOT EXISTS itens_pedidos (
        id SERIAL PRIMARY KEY,
        pedido_id INTEGER,
        codigoDesenho TEXT NOT NULL,
        quantidadePedido INTEGER NOT NULL,
        quantidadeEntregue INTEGER DEFAULT 0,
        FOREIGN KEY (pedido_id) REFERENCES pedidos(id) ON DELETE CASCADE
      )
    `);

    await db.run(`
      CREATE TABLE IF NOT EXISTS historico_entregas (
        id SERIAL PRIMARY KEY,
        pedido_id INTEGER,
        item_id INTEGER,
        quantidadeEntregue INTEGER NOT NULL,
        dataEdicao TEXT NOT NULL,
        FOREIGN KEY (pedido_id) REFERENCES pedidos(id) ON DELETE CASCADE,
        FOREIGN KEY (item_id) REFERENCES itens_pedidos(id) ON DELETE CASCADE
      )
    `);

    await db.run(`
      CREATE TABLE IF NOT EXISTS historico_observacoes (
        id SERIAL PRIMARY KEY,
        pedido_id INTEGER,
        observacao TEXT NOT NULL,
        dataEdicao TEXT NOT NULL,
        FOREIGN KEY (pedido_id) REFERENCES pedidos(id) ON DELETE CASCADE
      )
    `);

    await db.run(`
      CREATE TABLE IF NOT EXISTS chicotes (
        id SERIAL PRIMARY KEY,
        cliente TEXT NOT NULL,
        codigoItemCliente TEXT NOT NULL,
        codigoDca TEXT,
        arquivoOrigem TEXT,
        criadoEm TEXT NOT NULL,
        atualizadoEm TEXT NOT NULL,
        UNIQUE (cliente, codigoItemCliente)
      )
    `);

    await db.run(`
      CREATE TABLE IF NOT EXISTS etapas_chicote (
        id SERIAL PRIMARY KEY,
        chicote_id INTEGER NOT NULL,
        ordem INTEGER NOT NULL,
        nome TEXT NOT NULL,
        setor TEXT,
        quemTexto TEXT,
        colaboradores INTEGER,
        instrucoes TEXT,
        FOREIGN KEY (chicote_id) REFERENCES chicotes(id) ON DELETE CASCADE
      )
    `);

    await db.run(`
      CREATE TABLE IF NOT EXISTS usuarios_pcp (
        id SERIAL PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        senhaHash TEXT NOT NULL,
        nome TEXT NOT NULL,
        criadoEm TEXT NOT NULL
      )
    `);

    await db.run(`
      CREATE TABLE IF NOT EXISTS colaboradores (
        id SERIAL PRIMARY KEY,
        matricula TEXT NOT NULL UNIQUE,
        nome TEXT NOT NULL,
        setor TEXT NOT NULL,
        criadoEm TEXT NOT NULL
      )
    `);

    await db.run(`ALTER TABLE itens_pedidos ADD COLUMN IF NOT EXISTS chicote_id INTEGER REFERENCES chicotes(id)`);
    await db.run(`ALTER TABLE itens_pedidos ADD COLUMN IF NOT EXISTS prioritario INTEGER DEFAULT 0`);

    await db.run(`
      CREATE TABLE IF NOT EXISTS execucoes_etapa (
        id SERIAL PRIMARY KEY,
        item_pedido_id INTEGER NOT NULL,
        etapa_chicote_id INTEGER NOT NULL,
        colaborador_id INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'em_andamento',
        inicio TEXT NOT NULL,
        tempoAcumulado FLOAT DEFAULT 0,
        dataPausada TEXT,
        dataConclusao TEXT,
        FOREIGN KEY (item_pedido_id) REFERENCES itens_pedidos(id) ON DELETE CASCADE,
        FOREIGN KEY (etapa_chicote_id) REFERENCES etapas_chicote(id) ON DELETE CASCADE,
        FOREIGN KEY (colaborador_id) REFERENCES colaboradores(id) ON DELETE CASCADE
      )
    `);

    // Quantas peças do item essa execução produziu — permite concluir uma etapa parcialmente
    // (quantidade menor que a do item) e continuar liberando a etapa pra novas execuções até
    // a soma bater a quantidade total pedida.
    await db.run(`ALTER TABLE execucoes_etapa ADD COLUMN IF NOT EXISTS quantidadeProduzida INTEGER`);
    // Backfill: execuções concluídas antes desse campo existir seguiam a regra antiga (1 execução
    // = item inteiro). Sem isso, etapas já finalizadas no histórico apareceriam como incompletas.
    await db.run(`
      UPDATE execucoes_etapa ex
      SET quantidadeProduzida = ip.quantidadePedido
      FROM itens_pedidos ip
      WHERE ex.item_pedido_id = ip.id
        AND ex.status = 'concluido'
        AND ex.quantidadeProduzida IS NULL
    `);

    // Agrupa execuções de etapas "mescladas" (ex: dois passos simples feitos ao mesmo tempo,
    // um único cronômetro). Todas as execuções do mesmo grupo compartilham esse valor — a
    // primeira aponta pro próprio id, as demais apontam pro id dela. Pausar/retomar/concluir
    // uma propaga o mesmo status/tempo/quantidade pras outras do grupo.
    await db.run(`ALTER TABLE execucoes_etapa ADD COLUMN IF NOT EXISTS grupoExecucaoId INTEGER`);

    // Início do trecho que a última pausa encerrou (último início/retomada). dataPausada é
    // sobrescrita ao retomar, então sem isso não dá pra saber até onde dá pra recuar o
    // horário de uma pausa ao corrigi-la. Pausas anteriores a essa coluna ficam NULL.
    await db.run(`ALTER TABLE execucoes_etapa ADD COLUMN IF NOT EXISTS inicioUltimoTrecho TEXT`);

    // Cada período contínuo em que uma execução ficou em andamento (iniciar/retomar → pausar/
    // concluir). Só serve pro relatório dividir o tempo por dia quando a etapa atravessa dias;
    // o tempo da execução continua vindo de tempoAcumulado. Execuções anteriores a essa tabela
    // não têm trechos (ou têm só os últimos) e o relatório trata como aproximadas.
    await db.run(`
      CREATE TABLE IF NOT EXISTS execucoes_trechos (
        id SERIAL PRIMARY KEY,
        execucao_id INTEGER NOT NULL REFERENCES execucoes_etapa(id) ON DELETE CASCADE,
        inicio TEXT NOT NULL,
        fim TEXT
      )
    `);
    await db.run('CREATE INDEX IF NOT EXISTS idx_execucoes_trechos_execucao ON execucoes_trechos (execucao_id)');

    // Prioridade/ordem migrou de itens_pedidos pra pedidos (item.prioritario fica sem uso a partir daqui)
    await db.run(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS prioritario INTEGER DEFAULT 0`);
    await db.run(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS ordemPrioridade INTEGER`);

    await db.run(`ALTER TABLE chicotes ADD COLUMN IF NOT EXISTS tempoIdeal FLOAT`);
    await db.run(`ALTER TABLE etapas_chicote ADD COLUMN IF NOT EXISTS tempoIdeal FLOAT`);

    // Módulo Financeiro: OC do cliente (por pedido), valor unitário e faturamento (por item).
    await db.run(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS ocCliente TEXT`);
    await db.run(`ALTER TABLE itens_pedidos ADD COLUMN IF NOT EXISTS valorUnitario FLOAT`);
    // faturado/valorFaturado/dataFaturamento vêm do modelo antigo (faturamento único por item) e
    // ficam como cache do estado mais recente; quantidadeFaturada + historico_faturamentos abaixo
    // são a fonte de verdade, permitindo faturar em mais de uma vez (faturamento parcial).
    await db.run(`ALTER TABLE itens_pedidos ADD COLUMN IF NOT EXISTS faturado INTEGER DEFAULT 0`);
    await db.run(`ALTER TABLE itens_pedidos ADD COLUMN IF NOT EXISTS valorFaturado FLOAT`);
    await db.run(`ALTER TABLE itens_pedidos ADD COLUMN IF NOT EXISTS dataFaturamento TEXT`);
    await db.run(`ALTER TABLE itens_pedidos ADD COLUMN IF NOT EXISTS quantidadeFaturada INTEGER DEFAULT 0`);
    // Nova data de entrega combinada por item (reprogramação), editável direto na tela do Financeiro.
    await db.run(`ALTER TABLE itens_pedidos ADD COLUMN IF NOT EXISTS novaPrevisaoEntrega TEXT`);

    await db.run(`
      CREATE TABLE IF NOT EXISTS historico_faturamentos (
        id SERIAL PRIMARY KEY,
        item_id INTEGER NOT NULL,
        quantidadeFaturada INTEGER NOT NULL,
        valorFaturado FLOAT NOT NULL,
        dataFaturamento TEXT NOT NULL,
        FOREIGN KEY (item_id) REFERENCES itens_pedidos(id) ON DELETE CASCADE
      )
    `);

    // Migração única: itens que já tinham sido faturados no modelo antigo (flag faturado=1,
    // um faturamento só, valor de quantidadeEntregue na época) viram o primeiro evento do
    // histórico, senão eles ficariam com quantidadeFaturada=0 e pareceriam nunca faturados.
    await db.run(`
      INSERT INTO historico_faturamentos (item_id, quantidadeFaturada, valorFaturado, dataFaturamento)
      SELECT id, quantidadeEntregue, valorFaturado, dataFaturamento
      FROM itens_pedidos
      WHERE faturado = 1
        AND valorFaturado IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM historico_faturamentos WHERE item_id = itens_pedidos.id)
    `);
    await db.run(`
      UPDATE itens_pedidos SET quantidadeFaturada = quantidadeEntregue
      WHERE faturado = 1 AND quantidadeFaturada = 0
    `);

    // Migração única: PUT /pedidos/:id zerava a quantidadeEntregue ao concluir um pedido,
    // mas em seguida sobrescrevia com o valor antigo enviado pelo formulário — pedidos
    // concluídos ficaram com saldo pendente que nunca mais seria fechado. Corrige o saldo
    // pra bater com "concluído" e registra a diferença no histórico de entregas.
    const dataMigracaoSaldoConcluido = formatDateToLocalISO(new Date(), 'migracao-saldo-concluido');
    await db.run(`
      INSERT INTO historico_entregas (pedido_id, item_id, quantidadeEntregue, dataEdicao)
      SELECT ip.pedido_id, ip.id, ip.quantidadePedido - ip.quantidadeEntregue, $1
      FROM itens_pedidos ip
      JOIN pedidos p ON p.id = ip.pedido_id
      WHERE p.status = 'concluido' AND ip.quantidadeEntregue < ip.quantidadePedido
    `, [dataMigracaoSaldoConcluido]);
    await db.run(`
      UPDATE itens_pedidos ip SET quantidadeEntregue = ip.quantidadePedido
      FROM pedidos p
      WHERE p.id = ip.pedido_id AND p.status = 'concluido' AND ip.quantidadeEntregue < ip.quantidadePedido
    `);

    await db.run(`
      CREATE TABLE IF NOT EXISTS financeiro_clientes_ocultos (
        id SERIAL PRIMARY KEY,
        empresa TEXT NOT NULL UNIQUE,
        ocultadoEm TEXT NOT NULL
      )
    `);

    await db.run(`
      CREATE TABLE IF NOT EXISTS desenhos_chicote (
        id SERIAL PRIMARY KEY,
        chicote_id INTEGER REFERENCES chicotes(id) ON DELETE SET NULL,
        cliente TEXT NOT NULL,
        codigoArquivo TEXT NOT NULL,
        nomeArquivo TEXT NOT NULL,
        tipoArquivo TEXT,
        tamanho INTEGER,
        conteudo BYTEA NOT NULL,
        criadoEm TEXT NOT NULL
      )
    `);
    // Ao reimportar/revincular um desenho com o mesmo código pro mesmo chicote, a versão
    // anterior fica com ativo=false (histórico) em vez de ser substituída/perdida.
    await db.run(`ALTER TABLE desenhos_chicote ADD COLUMN IF NOT EXISTS ativo BOOLEAN NOT NULL DEFAULT true`);

    // Configuração simples chave/valor. Usada hoje pro sinal de "reiniciar app" (admin
    // dispara depois de um deploy; todo app aberto — colaborador ou PCP — recarrega
    // sozinho ao notar que o valor mudou).
    await db.run(`
      CREATE TABLE IF NOT EXISTS app_config (
        chave TEXT PRIMARY KEY,
        valor TEXT
      )
    `);

    // Inscrições de push notification (sino do PCP/admin também no celular). Uma linha
    // por navegador/dispositivo que ativou; endpoint é único por inscrição do navegador.
    await db.run(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id SERIAL PRIMARY KEY,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        criadoEm TEXT NOT NULL
      )
    `);

    await db.run(`
      CREATE TABLE IF NOT EXISTS avisos_serao (
        id SERIAL PRIMARY KEY,
        data TEXT NOT NULL,
        horarioLimite TEXT NOT NULL,
        criadoEm TEXT NOT NULL
      )
    `);
    await db.run('ALTER TABLE avisos_serao DROP COLUMN IF EXISTS setores');

    await db.run(`
      CREATE TABLE IF NOT EXISTS respostas_serao (
        id SERIAL PRIMARY KEY,
        aviso_id INTEGER NOT NULL REFERENCES avisos_serao(id) ON DELETE CASCADE,
        colaborador_id INTEGER NOT NULL REFERENCES colaboradores(id) ON DELETE CASCADE,
        resposta TEXT NOT NULL,
        respondidoEm TEXT NOT NULL,
        UNIQUE (aviso_id, colaborador_id)
      )
    `);

    await db.run(`
      CREATE TABLE IF NOT EXISTS notificacoes (
        id SERIAL PRIMARY KEY,
        tipo TEXT NOT NULL,
        titulo TEXT NOT NULL,
        mensagem TEXT,
        rota TEXT,
        criadoEm TEXT NOT NULL
      )
    `);
  } catch (err) {
    console.error('Erro ao inicializar o banco:', err.message);
  }
};

const removerAcentos = (str) => (str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');

const chaveComparacaoEmpresa = (str) => removerAcentos(str).trim().toUpperCase().replace(/\s+/g, ' ');

// Evita duplicar cliente por erro de digitação de acento/caixa/espaço (ex: "PROGAS" vs
// "PROGÁS"): se já existe um cliente com a mesma grafia normalizada, usa a grafia já
// cadastrada; senão, padroniza espaço/caixa mas preserva os acentos digitados (cliente novo).
const resolverNomeEmpresa = async (empresaDigitada) => {
  const digitada = (empresaDigitada || '').trim().replace(/\s+/g, ' ');
  if (!digitada) return digitada;
  const chave = chaveComparacaoEmpresa(digitada);
  const existentes = await db.all('SELECT DISTINCT empresa FROM pedidos');
  const match = existentes.find((e) => chaveComparacaoEmpresa(e.empresa) === chave);
  return match ? match.empresa : digitada.toUpperCase();
};

// Compara como texto (formato "YYYY-MM-DD HH:MM:SS", igual ao formatDateToLocalISO) em vez
// de "new Date(horarioLimite) < new Date()": o servidor (Render) roda em UTC, então parsear a
// string sem fuso explícito e comparar como Date daria o horário limite como 3h mais cedo do
// que o combinado em horário de Brasília.
const avisoSeraoExpirado = (horarioLimite) => horarioLimite < formatDateToLocalISO(new Date());

// Formata "YYYY-MM-DD"/"YYYY-MM-DD HH:MM:SS" direto como texto, sem passar por
// `new Date(...)` — pelo mesmo motivo do avisoSeraoExpirado acima: essas strings já
// representam horário de Brasília, e parsear como Date no servidor (UTC) desloca 3h.
const formatarDataBR = (dataISO) => {
  const [ano, mes, dia] = dataISO.split('-');
  return `${dia}/${mes}/${ano}`;
};
const formatarDataHoraBR = (dataHoraTexto) => {
  const [dataParte, horaParte] = dataHoraTexto.split(' ');
  return `${formatarDataBR(dataParte)}, ${horaParte.slice(0, 5)}`;
};

// Central de notificações (sino admin/PCP) — chamada a partir dos mesmos pontos
// que já disparam e-mail, em vez de duplicar a lógica de detecção de evento.
const criarNotificacao = async ({ tipo, titulo, mensagem, rota }) => {
  try {
    const criadoEm = formatDateToLocalISO(new Date(), 'notificacao');
    await db.run(
      'INSERT INTO notificacoes (tipo, titulo, mensagem, rota, criadoEm) VALUES ($1, $2, $3, $4, $5)',
      [tipo, titulo, mensagem || null, rota || null, criadoEm]
    );
  } catch (error) {
    console.error('Erro ao criar notificação:', error.message);
  }
  await enviarPushParaTodos({ titulo, mensagem, rota });
};

// Manda a mesma notificação como push nativo pra quem ativou no celular/navegador.
// Reaproveita as inscrições salvas em push_subscriptions; inscrição que não existe mais
// (usuário desinstalou, trocou de aparelho etc — status 404/410) é removida na hora.
const enviarPushParaTodos = async ({ titulo, mensagem, rota }) => {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return;
  try {
    const inscricoes = await db.all('SELECT * FROM push_subscriptions');
    if (inscricoes.length === 0) return;
    const payload = JSON.stringify({ title: titulo, body: mensagem || '', url: rota || '/' });
    await Promise.all(inscricoes.map(async (inscricao) => {
      try {
        await webpush.sendNotification(
          { endpoint: inscricao.endpoint, keys: { p256dh: inscricao.p256dh, auth: inscricao.auth } },
          payload
        );
      } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 410) {
          await db.run('DELETE FROM push_subscriptions WHERE endpoint = $1', [inscricao.endpoint]);
        } else {
          console.error('Erro ao enviar push:', error.message);
        }
      }
    }));
  } catch (error) {
    console.error('Erro ao enviar notificações push:', error.message);
  }
};

const converterFormatoData = (dataInput) => {
  if (!dataInput || typeof dataInput !== 'string' || dataInput.includes('undefined')) {
    return new Date().toISOString().slice(0, 19).replace('T', ' ');
  }

  const isoFormatRegex = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
  if (isoFormatRegex.test(dataInput)) {
    const parsedDate = new Date(dataInput);
    if (!isNaN(parsedDate)) {
      return dataInput;
    }
  }

  const parsedDate = new Date(dataInput);
  if (!isNaN(parsedDate)) {
    return parsedDate.toISOString().slice(0, 19).replace('T', ' ');
  }

  return new Date().toISOString().slice(0, 19).replace('T', ' ');
};

const montarEmail = (pedido, itens, observacao, quantidadesEditadas) => {
  const detalhesPedido = `
    Detalhes do Pedido:
    - Empresa: ${pedido.empresa || 'Não informado'}
    - Número da ${empresaConfig.sigla()}: ${pedido.numeroOS || 'Não informado'}
    - Data de Entrada: ${pedido.dataEntrada ? new Date(pedido.dataEntrada).toLocaleDateString('pt-BR') : 'Não informado'}
    - Previsão de Entrega: ${pedido.previsaoEntrega ? new Date(pedido.previsaoEntrega).toLocaleDateString('pt-BR') : 'Não informado'}
    - Responsável: ${pedido.responsavel || 'Não informado'}
    - Status: ${pedido.status || 'Não informado'}
    - Início: ${pedido.inicio}
    ${pedido.dataConclusao ? `- Conclusão: ${pedido.dataConclusao}` : ''}
    - Tempo (min): ${pedido.tempo || 0}
    - Pausado: ${pedido.pausado ? 'Sim' : 'Não'}
    - Tempo Pausado (min): ${pedido.tempoPausado || 0}
    Itens:
    ${itens.map(item => `- Código: ${item.codigoDesenho}, Qtd Pedida: ${item.quantidadePedido}, Qtd Entregue: ${item.quantidadeEntregue}, Saldo: ${item.quantidadePedido - item.quantidadeEntregue}`).join('\n')}
  `;

  const quantidadesEditadasText = quantidadesEditadas && quantidadesEditadas.length > 0 ? `
    Quantidade Editada:
    ${quantidadesEditadas.map(edit => `- Código: ${edit.codigoDesenho}, QTD: ${edit.quantidade}, Peso: ${pedido.peso || 'Não informado'}, Volume: ${pedido.volume || 'Não informado'}`).join('\n')}
  ` : '';

  const observacaoText = observacao ? `${observacao}\n\n` : '';
  return `${observacaoText}${detalhesPedido}${quantidadesEditadasText}`.trim();
};

if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
  throw new Error('EMAIL_USER and EMAIL_PASS must be set in the environment');
}

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

if (!process.env.AUTH_USERNAME || !process.env.AUTH_PASSWORD) {
  throw new Error('AUTH_USERNAME and AUTH_PASSWORD must be set in the environment');
}

app.post('/login', (req, res) => {
  const { username, password } = req.body;
  if (username === process.env.AUTH_USERNAME && password === process.env.AUTH_PASSWORD) {
    res.json({ success: true, token: gerarToken({ tipo: 'admin', id: 'admin', nome: username }) });
  } else {
    res.status(401).json({ success: false });
  }
});

// Sinal de "reiniciar app": o frontend (colaborador e PCP) faz polling desse valor e
// recarrega a página sozinho quando ele muda — usado depois de um deploy pra garantir
// que quem já estava com o app aberto pegue a versão nova sem precisar avisar um por um.
app.get('/app/reload-sinal', async (req, res) => {
  try {
    const row = await db.get("SELECT valor FROM app_config WHERE chave = 'reload_em'");
    res.json({ reloadEm: row?.valor || null });
  } catch (error) {
    console.error('Erro ao buscar sinal de reload:', error.message);
    res.status(500).json({ message: 'Erro ao buscar sinal de reload', error: error.message });
  }
});

app.post('/app/reload-sinal/disparar', async (req, res) => {
  try {
    const agora = formatDateToLocalISO(new Date(), 'reload-sinal');
    await db.run(
      `INSERT INTO app_config (chave, valor) VALUES ('reload_em', $1)
       ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor`,
      [agora]
    );
    res.json({ reloadEm: agora });
  } catch (error) {
    console.error('Erro ao disparar sinal de reload:', error.message);
    res.status(500).json({ message: 'Erro ao disparar sinal de reload', error: error.message });
  }
});

app.get('/push/public-key', (req, res) => {
  res.json({ publicKey: VAPID_PUBLIC_KEY || null });
});

app.post('/push/subscribe', async (req, res) => {
  const { endpoint, keys } = req.body || {};
  if (!endpoint || !keys?.p256dh || !keys?.auth) {
    return res.status(400).json({ message: 'Inscrição de push inválida.' });
  }
  try {
    const criadoEm = formatDateToLocalISO(new Date(), 'push-subscribe');
    await db.run(
      `INSERT INTO push_subscriptions (endpoint, p256dh, auth, criadoEm) VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
      [endpoint, keys.p256dh, keys.auth, criadoEm]
    );
    res.status(201).json({ success: true });
  } catch (error) {
    console.error('Erro ao salvar inscrição de push:', error.message);
    res.status(500).json({ message: 'Erro ao salvar inscrição de push', error: error.message });
  }
});

app.post('/push/unsubscribe', async (req, res) => {
  const { endpoint } = req.body || {};
  if (!endpoint) {
    return res.status(400).json({ message: 'endpoint é obrigatório.' });
  }
  try {
    await db.run('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    res.json({ success: true });
  } catch (error) {
    console.error('Erro ao remover inscrição de push:', error.message);
    res.status(500).json({ message: 'Erro ao remover inscrição de push', error: error.message });
  }
});

app.get('/pcp/usuarios', async (req, res) => {
  try {
    const usuarios = await db.all('SELECT id, username, nome, criadoEm FROM usuarios_pcp ORDER BY nome');
    res.json(usuarios.map((u) => ({ id: u.id, username: u.username, nome: u.nome, criadoEm: u.criadoem })));
  } catch (error) {
    console.error('Erro ao listar usuários PCP:', error.message);
    res.status(500).json({ message: 'Erro ao listar usuários PCP', error: error.message });
  }
});

app.delete('/pcp/usuarios/:id', async (req, res) => {
  try {
    const resultado = await db.run('DELETE FROM usuarios_pcp WHERE id = $1', [req.params.id]);
    if (resultado.changes === 0) {
      return res.status(404).json({ message: 'Usuário PCP não encontrado' });
    }
    res.json({ sucesso: true });
  } catch (error) {
    console.error('Erro ao remover usuário PCP:', error.message);
    res.status(500).json({ message: 'Erro ao remover usuário PCP', error: error.message });
  }
});

app.post('/pcp/usuarios', async (req, res) => {
  const { username, senha, nome } = req.body;
  if (!username || !senha || !nome) {
    return res.status(400).json({ message: 'Usuário, senha e nome são obrigatórios.' });
  }
  try {
    const senhaHash = await bcrypt.hash(senha, 10);
    const criadoEm = formatDateToLocalISO(new Date(), 'pcp-usuario');
    const result = await db.get(
      'INSERT INTO usuarios_pcp (username, senhaHash, nome, criadoEm) VALUES ($1, $2, $3, $4) RETURNING id, username, nome',
      [username, senhaHash, nome, criadoEm]
    );
    res.status(201).json(result);
  } catch (error) {
    if (error.message.includes('duplicate key')) {
      return res.status(409).json({ message: 'Já existe uma conta de PCP com esse usuário.' });
    }
    console.error('Erro ao criar usuário PCP:', error.message);
    res.status(500).json({ message: 'Erro ao criar usuário PCP', error: error.message });
  }
});

app.post('/pcp/login', async (req, res) => {
  const { username, senha } = req.body;
  try {
    const usuario = await db.get('SELECT id, username, nome, senhahash FROM usuarios_pcp WHERE username = $1', [username]);
    if (!usuario) {
      return res.status(401).json({ message: 'Usuário ou senha incorretos.' });
    }
    const senhaCorreta = await bcrypt.compare(senha || '', usuario.senhahash);
    if (!senhaCorreta) {
      return res.status(401).json({ message: 'Usuário ou senha incorretos.' });
    }
    // Token já sai pronto (mesmo mecanismo do admin); as rotas de PCP ainda não exigem.
    res.json({
      id: usuario.id, username: usuario.username, nome: usuario.nome,
      token: gerarToken({ tipo: 'pcp', id: usuario.id, nome: usuario.nome }),
    });
  } catch (error) {
    console.error('Erro ao autenticar PCP:', error.message);
    res.status(500).json({ message: 'Erro ao autenticar', error: error.message });
  }
});

app.get('/colaboradores', async (req, res) => {
  try {
    const colaboradores = await db.all('SELECT id, matricula, nome, setor, criadoEm FROM colaboradores ORDER BY nome');
    res.json(colaboradores.map((c) => ({
      id: c.id,
      matricula: c.matricula,
      nome: c.nome,
      setor: c.setor,
      criadoEm: c.criadoem,
    })));
  } catch (error) {
    console.error('Erro ao listar colaboradores:', error.message);
    res.status(500).json({ message: 'Erro ao listar colaboradores', error: error.message });
  }
});

app.get('/colaboradores/:id/execucoes', async (req, res) => {
  try {
    const colaborador = await db.get('SELECT id, nome, matricula FROM colaboradores WHERE id = $1', [req.params.id]);
    if (!colaborador) {
      return res.status(404).json({ message: 'Colaborador não encontrado' });
    }
    const execucoes = await db.all(
      `SELECT ex.id, ex.status, ex.inicio, ex.dataConclusao, ex.tempoAcumulado,
              ec.nome AS etapaNome, c.cliente, c.codigoItemCliente, p.id AS pedidoId, p.empresa, p.numeroOS
       FROM execucoes_etapa ex
       JOIN etapas_chicote ec ON ec.id = ex.etapa_chicote_id
       JOIN chicotes c ON c.id = ec.chicote_id
       JOIN itens_pedidos ip ON ip.id = ex.item_pedido_id
       JOIN pedidos p ON p.id = ip.pedido_id
       WHERE ex.colaborador_id = $1
       ORDER BY ex.inicio DESC`,
      [req.params.id]
    );
    res.json({
      colaborador: { id: colaborador.id, nome: colaborador.nome, matricula: colaborador.matricula },
      execucoes: execucoes.map((ex) => ({
        id: ex.id,
        status: ex.status,
        inicio: ex.inicio,
        dataConclusao: ex.dataconclusao,
        tempoSegundos: Number(ex.tempoacumulado) || 0,
        etapaNome: ex.etapanome,
        cliente: ex.cliente,
        codigoItemCliente: ex.codigoitemcliente,
        pedidoId: ex.pedidoid,
        empresa: ex.empresa,
        numeroOS: ex.numeroos,
      })),
    });
  } catch (error) {
    console.error('Erro ao buscar execuções do colaborador:', error.message);
    res.status(500).json({ message: 'Erro ao buscar execuções do colaborador', error: error.message });
  }
});

// "AAAA-MM-DD" do dia seguinte, sem passar pelo fuso do servidor.
const diaSeguinte = (dia) => {
  const [a, m, d] = dia.split('-').map(Number);
  return new Date(Date.UTC(a, m - 1, d + 1)).toISOString().slice(0, 10);
};

// Quebra um trecho [inicio, fim] (datas "AAAA-MM-DD HH:mm:ss") em pedaços de um dia cada.
const dividirTrechoPorDia = (inicio, fim) => {
  // Trecho de duração zero (pausou no mesmo segundo) ainda marca presença no dia.
  if (inicio >= fim) return [{ dia: inicio.slice(0, 10), inicio, fim: inicio, segundos: 0 }];
  const pedacos = [];
  let atual = inicio;
  while (atual < fim) {
    const dia = atual.slice(0, 10);
    const fimDoDia = `${diaSeguinte(dia)} 00:00:00`;
    const fimPedaco = fim < fimDoDia ? fim : fimDoDia;
    pedacos.push({ dia, inicio: atual, fim: fimPedaco, segundos: calcularTempoSegundos(atual, fimPedaco) });
    atual = fimPedaco;
  }
  return pedacos;
};

// Relatório do que o colaborador fez num período (dia, mês ou ano), entre "de" e "ate"
// (AAAA-MM-DD, inclusivos), com OS, item e etapa. Uma linha por execução por dia:
// - execução com todos os trechos registrados: o tempo é dividido pelos dias em que ela
//   realmente rodou (etapa que atravessou dias aparece em cada dia com a sua parte);
// - execução antiga (sem trechos, ou trechos que não batem com o tempo acumulado — ex: correção
//   manual): uma linha só no dia em que começou com o tempo inteiro, marcada como aproximada
//   quando terminou/pausou em outro dia.
app.get('/colaboradores/:id/execucoes-periodo', async (req, res) => {
  const formatoData = /^\d{4}-\d{2}-\d{2}$/;
  const { de, ate } = req.query;
  if (!formatoData.test(de || '') || !formatoData.test(ate || '')) {
    return res.status(400).json({ message: 'Informe o período (de e ate) no formato AAAA-MM-DD.' });
  }
  try {
    const colaborador = await db.get('SELECT id, nome, matricula FROM colaboradores WHERE id = $1', [req.params.id]);
    if (!colaborador) {
      return res.status(404).json({ message: 'Colaborador não encontrado' });
    }
    const execucoes = await db.all(
      `SELECT ex.id, ex.status, ex.inicio, ex.dataPausada, ex.dataConclusao, ex.tempoAcumulado, ex.quantidadeProduzida,
              ec.nome AS etapaNome, ec.ordem AS etapaOrdem,
              c.cliente, c.codigoItemCliente,
              ip.codigoDesenho, ip.quantidadePedido,
              p.id AS pedidoId, p.empresa, p.numeroOS
       FROM execucoes_etapa ex
       LEFT JOIN etapas_chicote ec ON ec.id = ex.etapa_chicote_id
       LEFT JOIN chicotes c ON c.id = ec.chicote_id
       LEFT JOIN itens_pedidos ip ON ip.id = ex.item_pedido_id
       LEFT JOIN pedidos p ON p.id = ip.pedido_id
       WHERE ex.colaborador_id = $1
         AND (LEFT(ex.inicio, 10) BETWEEN $2 AND $3
              OR EXISTS (SELECT 1 FROM execucoes_trechos t
                         WHERE t.execucao_id = ex.id AND LEFT(t.inicio, 10) <= $3
                           AND (t.fim IS NULL OR LEFT(t.fim, 10) >= $2)))
       ORDER BY ex.inicio ASC`,
      [req.params.id, de, ate]
    );
    const trechos = execucoes.length === 0 ? [] : await db.all(
      'SELECT execucao_id, inicio, fim FROM execucoes_trechos WHERE execucao_id = ANY($1::int[]) ORDER BY inicio ASC, id ASC',
      [execucoes.map((ex) => ex.id)]
    );
    const trechosPorExecucao = new Map();
    trechos.forEach((t) => {
      if (!trechosPorExecucao.has(t.execucao_id)) trechosPorExecucao.set(t.execucao_id, []);
      trechosPorExecucao.get(t.execucao_id).push(t);
    });

    const agora = formatDateToLocalISO(new Date(), 'execucoes-periodo');
    const linhas = [];
    execucoes.forEach((ex) => {
      const tempoAcumulado = Number(ex.tempoacumulado) || 0;
      let tempoTotal = tempoAcumulado;
      if (ex.status === 'em_andamento') tempoTotal += calcularTempoSegundos(ex.datapausada || ex.inicio, agora);
      const base = {
        id: ex.id,
        status: ex.status,
        inicio: ex.inicio,
        dataPausada: ex.status === 'pausado' ? ex.datapausada : null,
        dataConclusao: ex.dataconclusao,
        tempoTotalSegundos: Math.round(tempoTotal),
        quantidadeProduzida: ex.quantidadeproduzida,
        quantidadePedido: ex.quantidadepedido,
        etapaNome: ex.etapanome,
        etapaOrdem: ex.etapaordem,
        cliente: ex.cliente,
        codigoItemCliente: ex.codigoitemcliente,
        codigoDesenho: ex.codigodesenho,
        pedidoId: ex.pedidoid,
        empresa: ex.empresa,
        numeroOS: ex.numeroos,
      };

      // Trechos completos = o primeiro começa junto com a execução, só o último pode estar
      // aberto (e só se ela estiver em andamento) e a soma bate com o tempo acumulado.
      const lista = trechosPorExecucao.get(ex.id) || [];
      const fechados = lista.filter((t) => t.fim);
      const abertos = lista.filter((t) => !t.fim);
      const somaFechados = fechados.reduce((soma, t) => soma + calcularTempoSegundos(t.inicio, t.fim), 0);
      const completos = lista.length > 0
        && lista[0].inicio === ex.inicio
        && abertos.length === (ex.status === 'em_andamento' ? 1 : 0)
        && (abertos.length === 0 || abertos[0] === lista[lista.length - 1])
        && Math.abs(somaFechados - tempoAcumulado) <= 2 * Math.max(1, fechados.length);

      if (!completos) {
        const dia = ex.inicio.slice(0, 10);
        if (dia < de || dia > ate) return;
        const fimConhecido = ex.dataconclusao || (ex.status === 'pausado' ? ex.datapausada : null);
        const ultimoDia = ex.status === 'em_andamento' ? agora.slice(0, 10) : (fimConhecido || ex.inicio).slice(0, 10);
        linhas.push({
          ...base,
          dia,
          inicioNoDia: ex.inicio,
          fimNoDia: fimConhecido,
          tempoSegundos: Math.round(tempoTotal),
          aproximado: ultimoDia !== dia,
          outrosDias: ultimoDia !== dia,
        });
        return;
      }

      const porDia = new Map();
      lista.forEach((t) => {
        dividirTrechoPorDia(t.inicio, t.fim || agora).forEach((pedaco) => {
          const atual = porDia.get(pedaco.dia) || { inicio: pedaco.inicio, fim: pedaco.fim, segundos: 0 };
          atual.fim = pedaco.fim;
          atual.segundos += pedaco.segundos;
          porDia.set(pedaco.dia, atual);
        });
      });
      porDia.forEach((pedaco, dia) => {
        if (dia < de || dia > ate) return;
        linhas.push({
          ...base,
          dia,
          inicioNoDia: pedaco.inicio,
          // Trecho ainda aberto termina "agora" — não mostra como fim.
          fimNoDia: ex.status === 'em_andamento' && pedaco.fim === agora ? null : pedaco.fim,
          tempoSegundos: pedaco.segundos,
          aproximado: false,
          outrosDias: porDia.size > 1,
        });
      });
    });
    linhas.sort((a, b) => (a.dia === b.dia ? a.inicioNoDia.localeCompare(b.inicioNoDia) : a.dia.localeCompare(b.dia)));

    res.json({
      colaborador: { id: colaborador.id, nome: colaborador.nome, matricula: colaborador.matricula },
      execucoes: linhas,
    });
  } catch (error) {
    console.error('Erro ao buscar execuções do colaborador no período:', error.message);
    res.status(500).json({ message: 'Erro ao buscar execuções do colaborador no período', error: error.message });
  }
});

app.delete('/execucoes-etapa/:id', async (req, res) => {
  try {
    const resultado = await db.run('DELETE FROM execucoes_etapa WHERE id = $1', [req.params.id]);
    if (resultado.changes === 0) {
      return res.status(404).json({ message: 'Execução não encontrada' });
    }
    res.json({ sucesso: true });
  } catch (error) {
    console.error('Erro ao remover execução:', error.message);
    res.status(500).json({ message: 'Erro ao remover execução', error: error.message });
  }
});

app.delete('/colaboradores/:id', async (req, res) => {
  try {
    // colaborador_id em execucoes_etapa é ON DELETE CASCADE — apagar aqui apagaria
    // junto todo o histórico de execuções/tempos desse colaborador. Por padrão bloqueia
    // se já existir alguma; passando ?apagarHistorico=true o admin confirma que quer
    // apagar login e histórico juntos (ex: colaborador de teste).
    const temExecucoes = await db.all(
      'SELECT id FROM execucoes_etapa WHERE colaborador_id = $1',
      [req.params.id]
    );
    if (temExecucoes.length > 0 && req.query.apagarHistorico !== 'true') {
      return res.status(409).json({
        message: 'Esse colaborador já tem histórico de execuções registrado.',
        execucoes: temExecucoes.length,
      });
    }
    const resultado = await db.run('DELETE FROM colaboradores WHERE id = $1', [req.params.id]);
    if (resultado.changes === 0) {
      return res.status(404).json({ message: 'Colaborador não encontrado' });
    }
    res.json({ sucesso: true });
  } catch (error) {
    console.error('Erro ao remover colaborador:', error.message);
    res.status(500).json({ message: 'Erro ao remover colaborador', error: error.message });
  }
});

app.post('/colaboradores', async (req, res) => {
  const { matricula, nome, setor } = req.body;
  if (!matricula || !nome || !setor) {
    return res.status(400).json({ message: 'Matrícula, nome e setor são obrigatórios.' });
  }
  try {
    const criadoEm = formatDateToLocalISO(new Date(), 'colaborador');
    const result = await db.get(
      'INSERT INTO colaboradores (matricula, nome, setor, criadoEm) VALUES ($1, $2, $3, $4) RETURNING id, matricula, nome, setor',
      [matricula, nome, setor, criadoEm]
    );
    res.status(201).json(result);
  } catch (error) {
    if (error.message.includes('duplicate key')) {
      return res.status(409).json({ message: 'Já existe um colaborador cadastrado com essa matrícula.' });
    }
    console.error('Erro ao cadastrar colaborador:', error.message);
    res.status(500).json({ message: 'Erro ao cadastrar colaborador', error: error.message });
  }
});

app.post('/colaboradores/login', async (req, res) => {
  const { matricula, senha } = req.body;
  if (senha !== process.env.COLABORADOR_SENHA_PADRAO) {
    return res.status(401).json({ message: 'Matrícula ou senha incorretos.' });
  }
  try {
    const colaborador = await db.get('SELECT id, matricula, nome, setor FROM colaboradores WHERE matricula = $1', [matricula]);
    if (!colaborador) {
      return res.status(401).json({ message: 'Matrícula ou senha incorretos.' });
    }
    // Token já sai pronto (mesmo mecanismo do admin); as rotas de colaborador ainda não exigem.
    res.json({ ...colaborador, token: gerarToken({ tipo: 'colaborador', id: colaborador.id, nome: colaborador.nome }) });
  } catch (error) {
    console.error('Erro ao autenticar colaborador:', error.message);
    res.status(500).json({ message: 'Erro ao autenticar', error: error.message });
  }
});

app.get('/notificacoes', async (req, res) => {
  try {
    const notificacoes = await db.all('SELECT * FROM notificacoes ORDER BY id DESC LIMIT 50');
    res.json(notificacoes.map((n) => ({
      id: n.id,
      tipo: n.tipo,
      titulo: n.titulo,
      mensagem: n.mensagem,
      rota: n.rota,
      criadoEm: n.criadoem,
    })));
  } catch (error) {
    console.error('Erro ao listar notificações:', error.message);
    res.status(500).json({ message: 'Erro ao listar notificações', error: error.message });
  }
});

const RESPOSTAS_SERAO_VALIDAS = new Set(['nao_vai', 'ate_1825', 'ate_1930', 'ate_2000', 'ate_2100']);
const RESPOSTAS_SERAO_LABELS = {
  nao_vai: 'Não vou ficar',
  ate_1825: 'Vou ficar até 18:25',
  ate_1930: 'Vou ficar até 19:30',
  ate_2000: 'Vou ficar até 20:00',
  ate_2100: 'Vou ficar até 21:00',
};

app.post('/avisos-serao', async (req, res) => {
  const { data, horarioLimite } = req.body;
  if (!data || !horarioLimite) {
    return res.status(400).json({ message: 'Data e horário limite são obrigatórios.' });
  }
  try {
    const criadoEm = formatDateToLocalISO(new Date(), 'aviso-serao');
    const result = await db.get(
      'INSERT INTO avisos_serao (data, horarioLimite, criadoEm) VALUES ($1, $2, $3) RETURNING id',
      [data, horarioLimite, criadoEm]
    );

    const dataFormatada = formatarDataBR(data);
    const horarioLimiteFormatado = formatarDataHoraBR(horarioLimite);

    try {
      const destinatarios = empresaConfig.destinatariosAlerta();
      for (const destinatario of destinatarios) {
        await transporter.sendMail({
          ...empresaConfig.remetente(),
          to: destinatario,
          subject: `Novo aviso de serão — ${dataFormatada}`,
          text: `Um novo aviso de serão foi cadastrado.\n\nData do serão: ${dataFormatada}\nColaboradores podem responder até: ${horarioLimiteFormatado}`,
        });
      }
    } catch (emailError) {
      console.error('Erro ao enviar e-mail de aviso de serão:', emailError.message);
    }

    await criarNotificacao({
      tipo: 'serao_criado',
      titulo: `Novo aviso de serão — ${dataFormatada}`,
      mensagem: `Colaboradores podem responder até ${horarioLimiteFormatado}`,
      rota: '/avisos-serao',
    });

    res.status(201).json({ id: result.id, data, horarioLimite, criadoEm });
  } catch (error) {
    console.error('Erro ao criar aviso de serão:', error.message);
    res.status(500).json({ message: 'Erro ao criar aviso de serão', error: error.message });
  }
});

app.get('/avisos-serao', async (req, res) => {
  try {
    const avisos = await db.all('SELECT * FROM avisos_serao ORDER BY data DESC, id DESC');
    const totalColaboradores = await db.get('SELECT COUNT(*)::int AS total FROM colaboradores');
    const resultado = [];
    for (const aviso of avisos) {
      const respondidos = await db.get(
        'SELECT COUNT(DISTINCT colaborador_id)::int AS total FROM respostas_serao WHERE aviso_id = $1',
        [aviso.id]
      );
      resultado.push({
        id: aviso.id,
        data: aviso.data,
        horarioLimite: aviso.horariolimite,
        criadoEm: aviso.criadoem,
        totalConvocados: totalColaboradores.total,
        totalRespondidos: respondidos.total,
      });
    }
    res.json(resultado);
  } catch (error) {
    console.error('Erro ao listar avisos de serão:', error.message);
    res.status(500).json({ message: 'Erro ao listar avisos de serão', error: error.message });
  }
});

app.get('/avisos-serao/:id', async (req, res) => {
  try {
    const aviso = await db.get('SELECT * FROM avisos_serao WHERE id = $1', [req.params.id]);
    if (!aviso) {
      return res.status(404).json({ message: 'Aviso não encontrado' });
    }
    const colaboradores = await db.all(
      `SELECT col.id, col.nome, col.matricula, col.setor, rs.resposta, rs.respondidoEm
       FROM colaboradores col
       LEFT JOIN respostas_serao rs ON rs.colaborador_id = col.id AND rs.aviso_id = $1
       ORDER BY col.setor, col.nome`,
      [aviso.id]
    );
    res.json({
      id: aviso.id,
      data: aviso.data,
      horarioLimite: aviso.horariolimite,
      criadoEm: aviso.criadoem,
      colaboradores: colaboradores.map((c) => ({
        id: c.id,
        nome: c.nome,
        matricula: c.matricula,
        setor: c.setor,
        resposta: c.resposta,
        respondidoEm: c.respondidoem,
      })),
    });
  } catch (error) {
    console.error('Erro ao buscar aviso de serão:', error.message);
    res.status(500).json({ message: 'Erro ao buscar aviso de serão', error: error.message });
  }
});

app.delete('/avisos-serao/:id', async (req, res) => {
  try {
    const resultado = await db.run('DELETE FROM avisos_serao WHERE id = $1', [req.params.id]);
    if (resultado.changes === 0) {
      return res.status(404).json({ message: 'Aviso não encontrado' });
    }
    res.json({ sucesso: true });
  } catch (error) {
    console.error('Erro ao encerrar aviso de serão:', error.message);
    res.status(500).json({ message: 'Erro ao encerrar aviso de serão', error: error.message });
  }
});

app.get('/avisos-serao-ativos', async (req, res) => {
  const { colaboradorId } = req.query;
  try {
    const avisos = await db.all('SELECT * FROM avisos_serao ORDER BY data');
    const resultado = [];
    for (const aviso of avisos) {
      let respostaAtual = null;
      if (colaboradorId) {
        const resposta = await db.get(
          'SELECT resposta FROM respostas_serao WHERE aviso_id = $1 AND colaborador_id = $2',
          [aviso.id, colaboradorId]
        );
        respostaAtual = resposta ? resposta.resposta : null;
      }
      resultado.push({
        id: aviso.id,
        data: aviso.data,
        horarioLimite: aviso.horariolimite,
        respostaAtual,
        expirado: avisoSeraoExpirado(aviso.horariolimite),
      });
    }
    res.json(resultado);
  } catch (error) {
    console.error('Erro ao buscar avisos de serão ativos:', error.message);
    res.status(500).json({ message: 'Erro ao buscar avisos de serão ativos', error: error.message });
  }
});

app.put('/avisos-serao/:id/resposta', async (req, res) => {
  const { colaboradorId, resposta } = req.body;
  if (!colaboradorId || !RESPOSTAS_SERAO_VALIDAS.has(resposta)) {
    return res.status(400).json({ message: 'Colaborador e resposta válida são obrigatórios.' });
  }
  try {
    const aviso = await db.get('SELECT * FROM avisos_serao WHERE id = $1', [req.params.id]);
    if (!aviso) {
      return res.status(404).json({ message: 'Aviso não encontrado' });
    }
    if (avisoSeraoExpirado(aviso.horariolimite)) {
      return res.status(403).json({ message: 'O horário limite pra responder esse aviso já passou.' });
    }
    const colaborador = await db.get('SELECT id, nome FROM colaboradores WHERE id = $1', [colaboradorId]);
    if (!colaborador) {
      return res.status(404).json({ message: 'Colaborador não encontrado' });
    }
    const respondidoEm = formatDateToLocalISO(new Date(), 'resposta-serao');
    await db.run(
      `INSERT INTO respostas_serao (aviso_id, colaborador_id, resposta, respondidoEm)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (aviso_id, colaborador_id) DO UPDATE SET resposta = $3, respondidoEm = $4`,
      [req.params.id, colaboradorId, resposta, respondidoEm]
    );
    await criarNotificacao({
      tipo: 'serao_resposta',
      titulo: `${colaborador.nome} respondeu ao serão`,
      mensagem: RESPOSTAS_SERAO_LABELS[resposta] || resposta,
      rota: '/avisos-serao',
    });
    res.json({ sucesso: true, resposta });
  } catch (error) {
    console.error('Erro ao registrar resposta de serão:', error.message);
    res.status(500).json({ message: 'Erro ao registrar resposta de serão', error: error.message });
  }
});

app.get('/pedidos/empresas', async (req, res) => {
  try {
    const linhas = await db.all('SELECT DISTINCT empresa FROM pedidos ORDER BY empresa');
    res.json(linhas.map((l) => l.empresa));
  } catch (error) {
    console.error('Erro ao listar empresas:', error.message);
    res.status(500).json({ message: 'Erro ao listar empresas', error: error.message });
  }
});

app.get('/pedidos/concluidos/resumo', async (req, res) => {
  // Alimenta o seletor de ano da tela de Concluídos e o contador do menu, sem precisar
  // trazer os pedidos inteiros (com itens/produção) só pra saber quantos existem.
  try {
    const linhas = await db.all(`
      SELECT substring(dataConclusao, 1, 4) AS ano, COUNT(*)::int AS total
      FROM pedidos
      WHERE status = 'concluido' AND dataConclusao IS NOT NULL
      GROUP BY ano
      ORDER BY ano DESC
    `);
    const anos = linhas.filter((l) => l.ano).map((l) => ({ ano: l.ano, total: l.total }));
    const total = anos.reduce((soma, a) => soma + a.total, 0);
    res.json({ anos, total });
  } catch (error) {
    console.error('Erro ao gerar resumo de concluídos:', error.message);
    res.status(500).json({ message: 'Erro ao gerar resumo de concluídos', error: error.message });
  }
});

app.get('/pedidos/buscar', async (req, res) => {
  // Busca leve (id/empresa/OS/status only) usada pela caixa de busca global — não traz
  // itens/produção, então pode varrer todo o histórico (inclusive concluídos antigos)
  // sem o custo de GET /pedidos completo.
  try {
    const termo = (req.query.termo || '').trim();
    if (termo.length < 2) {
      return res.json([]);
    }
    const linhas = await db.all(
      `SELECT id, empresa, numeroOS, status
       FROM pedidos
       WHERE empresa ILIKE '%' || $1 || '%' OR numeroOS ILIKE '%' || $1 || '%'
       ORDER BY id DESC
       LIMIT 20`,
      [termo]
    );
    res.json(linhas.map((p) => ({ id: p.id, empresa: p.empresa, numeroOS: p.numeroos, status: p.status })));
  } catch (error) {
    console.error('Erro ao buscar pedidos:', error.message);
    res.status(500).json({ message: 'Erro ao buscar pedidos', error: error.message });
  }
});

app.get('/pedidos', async (req, res) => {
  try {
    const { empresa, id, faturado, status, ano, mes } = req.query;
    // status=ativo é novo+andamento (o que precisa de acompanhamento em tempo real).
    // status=concluido normalmente vem acompanhado de ano (e opcionalmente mes/empresa) —
    // concluído é centenas de pedidos, então sem filtro a rota volta a trazer/reprocessar
    // produção de tudo de novo.
    let pedidos;
    if (id) {
      pedidos = await db.all('SELECT * FROM pedidos WHERE id = $1', [parseInt(id)]);
    } else {
      const condicoesPedidos = [];
      const paramsPedidos = [];
      if (empresa) {
        paramsPedidos.push(empresa);
        condicoesPedidos.push(`empresa = $${paramsPedidos.length}`);
      }
      if (status === 'ativo') {
        condicoesPedidos.push(`status IN ('novo', 'andamento')`);
      } else if (status) {
        paramsPedidos.push(status);
        condicoesPedidos.push(`status = $${paramsPedidos.length}`);
      }
      if (ano && mes) {
        paramsPedidos.push(`${ano}-${String(mes).padStart(2, '0')}-%`);
        condicoesPedidos.push(`dataConclusao LIKE $${paramsPedidos.length}`);
      } else if (ano) {
        paramsPedidos.push(`${ano}-%`);
        condicoesPedidos.push(`dataConclusao LIKE $${paramsPedidos.length}`);
      }
      pedidos = condicoesPedidos.length > 0
        ? await db.all(`SELECT * FROM pedidos WHERE ${condicoesPedidos.join(' AND ')}`, paramsPedidos)
        : await db.all('SELECT * FROM pedidos');
    }
    const filtrado = Boolean(empresa || id || status || ano || mes);
    const pedidoIds = pedidos.map((p) => p.id);
    // faturado=false: itens com saldo a faturar (quantidadeFaturada < quantidadePedido).
    // faturado=true: itens já faturados ao menos uma vez (quantidadeFaturada > 0) — um item
    // pode aparecer nos dois casos ao mesmo tempo quando foi faturado parcialmente.
    // Usado pelo Financeiro pra não carregar (e reprocessar produção de) todo o histórico
    // já faturado de um cliente antigo de uma vez.
    const itens = filtrado
      ? (pedidoIds.length === 0
          ? []
          : faturado === 'false'
          ? await db.all('SELECT * FROM itens_pedidos WHERE pedido_id = ANY($1::int[]) AND quantidadeFaturada < quantidadePedido', [pedidoIds])
          : faturado === 'true'
          ? await db.all('SELECT * FROM itens_pedidos WHERE pedido_id = ANY($1::int[]) AND quantidadeFaturada > 0', [pedidoIds])
          : await db.all('SELECT * FROM itens_pedidos WHERE pedido_id = ANY($1::int[])', [pedidoIds]))
      : await db.all('SELECT * FROM itens_pedidos');
    const obsCounts = await db.all('SELECT pedido_id, COUNT(*)::int AS count FROM historico_observacoes GROUP BY pedido_id');
    const obsCountMap = new Map(obsCounts.map(o => [o.pedido_id, o.count]));

    const chicoteIds = [...new Set(itens.filter((i) => i.chicote_id).map((i) => i.chicote_id))];
    const itemIdsComChicote = itens.filter((i) => i.chicote_id).map((i) => i.id);
    const producaoPorItem = new Map();
    if (itemIdsComChicote.length > 0) {
      const etapasChicotes = await db.all(
        'SELECT id, chicote_id, ordem, nome FROM etapas_chicote WHERE chicote_id = ANY($1::int[]) ORDER BY ordem',
        [chicoteIds]
      );
      const execucoesItens = await db.all(
        `SELECT ex.*, col.nome AS colaboradorNome FROM execucoes_etapa ex
         JOIN colaboradores col ON col.id = ex.colaborador_id
         WHERE ex.item_pedido_id = ANY($1::int[])`,
        [itemIdsComChicote]
      );
      itens.filter((i) => i.chicote_id).forEach((item) => {
        const etapasDoItem = etapasChicotes.filter((e) => e.chicote_id === item.chicote_id);
        const execucoesDoItem = execucoesItens.filter((ex) => ex.item_pedido_id === item.id);
        const qtd = Number(item.quantidadepedido);
        const etapasConcluidas = [];
        // Etapas cuja quantidade produzida (soma das execuções concluídas) já bate a
        // quantidade pedida — uma execução pausada/em andamento "órfã" nessas etapas (ex:
        // colaborador que pausou e nunca retomou, enquanto outro já fechou a etapa) não
        // deve contar como pendência real, senão o pedido nunca "libera" pra concluir.
        const etapasSatisfeitas = new Set();
        let todasConcluidas = etapasDoItem.length > 0;
        let somaTempoMedio = 0;
        etapasDoItem.forEach((e) => {
          const execucoesDaEtapa = execucoesDoItem.filter((ex) => ex.etapa_chicote_id === e.id);
          const concluidas = execucoesDaEtapa.filter((ex) => ex.status === 'concluido');
          if (concluidas.length === 0) {
            todasConcluidas = false;
            return;
          }
          const somaProduzida = concluidas.reduce((soma, ex) => soma + (Number(ex.quantidadeproduzida) || 0), 0);
          if (qtd <= 0 || somaProduzida >= qtd) {
            etapasSatisfeitas.add(e.id);
          }
          const tempoMedio = concluidas.reduce((soma, ex) => soma + (Number(ex.tempoacumulado) || 0), 0) / concluidas.length;
          somaTempoMedio += tempoMedio;
          etapasConcluidas.push({
            nome: e.nome,
            tempoSegundos: Math.round(tempoMedio),
            colaboradores: [...new Set(concluidas.map((ex) => ex.colaboradornome))],
          });
        });
        const temExecucaoAtiva = execucoesDoItem.some(
          (ex) => ex.status !== 'concluido' && !etapasSatisfeitas.has(ex.etapa_chicote_id)
        );
        const tempoTotalReal = todasConcluidas && qtd > 0 ? Math.round(somaTempoMedio / qtd) : null;
        producaoPorItem.set(item.id, {
          totalEtapas: etapasDoItem.length,
          etapasConcluidas,
          temExecucaoAtiva,
          tempoTotalReal,
        });
      });
    }

    const pedidosComItens = pedidos.map(pedido => {
      const tempoPausado = Number(pedido.tempopausado) || 0;
      let tempoFinal = tempoPausado;
      if (pedido.status === 'concluido') {
        tempoFinal = Number(pedido.tempo) || 0;
      } else if (pedido.status === 'andamento' && pedido.pausado !== '1') {
        const dataReferencia = pedido.datapausada || pedido.inicio;
        const tempoDecorrido = calcularTempo(dataReferencia, formatDateToLocalISO(new Date()));
        tempoFinal = tempoPausado + tempoDecorrido;
      }
      return {
        ...pedido,
        numeroOS: pedido.numeroos,
        dataEntrada: pedido.dataentrada,
        previsaoEntrega: pedido.previsaoentrega,
        dataConclusao: pedido.dataconclusao,
        dataPausada: pedido.datapausada,
        dataInicioPausa: pedido.datainiciopausa,
        inicio: converterFormatoData(pedido.inicio),
        dataConclusao: pedido.dataconclusao ? converterFormatoData(pedido.dataconclusao) : null,
        dataPausada: pedido.datapausada ? converterFormatoData(pedido.datapausada) : null,
        dataInicioPausa: pedido.datainiciopausa ? converterFormatoData(pedido.datainiciopausa) : null,
        tempo: tempoFinal,
        tempoPausado: tempoPausado,
        pausado: pedido.pausado ? pedido.pausado.toString() : '0',
        prioritario: pedido.prioritario === 1 || pedido.prioritario === true,
        ordemPrioridade: pedido.ordemprioridade,
        ocCliente: pedido.occliente,
        observacoesCount: obsCountMap.get(pedido.id) || 0,
        itens: itens.filter(item => item.pedido_id === pedido.id).map(item => ({
          ...item,
          codigoDesenho: item.codigodesenho,
          quantidadePedido: item.quantidadepedido,
          quantidadeEntregue: item.quantidadeentregue,
          chicoteId: item.chicote_id,
          valorUnitario: item.valorunitario,
          faturado: item.faturado === 1 || item.faturado === true,
          quantidadeFaturada: item.quantidadefaturada || 0,
          valorFaturado: item.valorfaturado,
          dataFaturamento: item.datafaturamento,
          novaPrevisaoEntrega: item.novaprevisaoentrega || null,
          producao: producaoPorItem.get(item.id) || null,
        }))
      };
    });
    res.json(pedidosComItens);
  } catch (err) {
    console.error('Erro ao listar pedidos:', err.message);
    res.status(500).json({ message: 'Erro ao listar pedidos', error: err.message });
  }
});

app.get('/financeiro/resumo', async (req, res) => {
  try {
    // Só itens com saldo a faturar (quantidadeFaturada < quantidadePedido): cliente 100%
    // faturado nem entra na soma, então some da lista sozinho — sem precisar listar todo
    // mundo e filtrar depois. Cliente com item sem valorUnitario ainda cadastrado continua
    // aparecendo (soma 0), que é o gancho pra entrar nele e preencher os valores.
    const itens = await db.all(
      `SELECT ip.quantidadePedido, ip.quantidadeFaturada, ip.valorUnitario, p.empresa
       FROM itens_pedidos ip
       JOIN pedidos p ON p.id = ip.pedido_id
       WHERE ip.quantidadeFaturada < ip.quantidadePedido`
    );
    const ocultos = await db.all('SELECT empresa FROM financeiro_clientes_ocultos');
    const ocultosSet = new Set(ocultos.map((o) => o.empresa));

    const porCliente = new Map();
    itens.forEach((item) => {
      if (ocultosSet.has(item.empresa)) return;
      const saldoAFaturar = Number(item.quantidadepedido) - Number(item.quantidadefaturada || 0);
      const valorAberto = item.valorunitario == null ? 0 : saldoAFaturar * Number(item.valorunitario);
      porCliente.set(item.empresa, (porCliente.get(item.empresa) || 0) + valorAberto);
    });

    const clientes = Array.from(porCliente.entries())
      .map(([empresa, valorEmAberto]) => ({ empresa, valorEmAberto }))
      .sort((a, b) => b.valorEmAberto - a.valorEmAberto || a.empresa.localeCompare(b.empresa));
    const totalGeral = clientes.reduce((soma, c) => soma + c.valorEmAberto, 0);

    res.json({ clientes, totalGeral });
  } catch (err) {
    console.error('Erro ao gerar resumo financeiro:', err.message);
    res.status(500).json({ message: 'Erro ao gerar resumo financeiro', error: err.message });
  }
});

app.get('/financeiro/clientes-ocultos', async (req, res) => {
  try {
    const ocultos = await db.all(
      'SELECT empresa, ocultadoEm FROM financeiro_clientes_ocultos ORDER BY empresa'
    );
    res.json(ocultos.map((o) => ({ empresa: o.empresa, ocultadoEm: o.ocultadoem })));
  } catch (err) {
    console.error('Erro ao listar clientes ocultos:', err.message);
    res.status(500).json({ message: 'Erro ao listar clientes ocultos', error: err.message });
  }
});

app.post('/financeiro/clientes-ocultos', async (req, res) => {
  const { empresa } = req.body;
  if (!empresa) {
    return res.status(400).json({ message: 'Empresa é obrigatória.' });
  }
  try {
    const agora = formatDateToLocalISO(new Date(), 'ocultar-cliente-financeiro');
    await db.run(
      `INSERT INTO financeiro_clientes_ocultos (empresa, ocultadoEm) VALUES ($1, $2)
       ON CONFLICT (empresa) DO NOTHING`,
      [empresa, agora]
    );
    res.json({ sucesso: true });
  } catch (err) {
    console.error('Erro ao ocultar cliente:', err.message);
    res.status(500).json({ message: 'Erro ao ocultar cliente', error: err.message });
  }
});

app.delete('/financeiro/clientes-ocultos/:empresa', async (req, res) => {
  try {
    await db.run('DELETE FROM financeiro_clientes_ocultos WHERE empresa = $1', [req.params.empresa]);
    res.json({ sucesso: true });
  } catch (err) {
    console.error('Erro ao reexibir cliente:', err.message);
    res.status(500).json({ message: 'Erro ao reexibir cliente', error: err.message });
  }
});

app.put('/itens-pedidos/:id/faturar', async (req, res) => {
  // Fatura só o saldo ainda não faturado (quantidadeEntregue - quantidadeFaturada), não o item
  // inteiro — permite chamar esse endpoint várias vezes conforme a produção vai entregando mais,
  // registrando cada chamada como um evento em historico_faturamentos (faturamento parcial).
  const id = parseInt(req.params.id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const itemResult = await client.query('SELECT * FROM itens_pedidos WHERE id = $1 FOR UPDATE', [id]);
    const item = itemResult.rows[0];
    if (!item) {
      throw Object.assign(new Error('Item não encontrado'), { status: 404 });
    }
    if (item.valorunitario === null || item.valorunitario === undefined) {
      throw Object.assign(new Error('Cadastre o valor unitário do item antes de faturar'), { status: 400 });
    }
    const quantidadeFaturadaAtual = item.quantidadefaturada || 0;
    const saldoFaturavel = Number(item.quantidadeentregue || 0) - quantidadeFaturadaAtual;
    if (saldoFaturavel <= 0) {
      throw Object.assign(new Error('Não há quantidade entregue pendente de faturamento pra esse item'), { status: 400 });
    }

    const valorFaturadoEvento = Number(item.valorunitario) * saldoFaturavel;
    const dataFaturamento = formatDateToLocalISO(new Date(), 'faturar-item');
    const novaQuantidadeFaturada = quantidadeFaturadaAtual + saldoFaturavel;
    const novoValorFaturadoTotal = Number(item.valorfaturado || 0) + valorFaturadoEvento;
    const totalmenteFaturado = novaQuantidadeFaturada >= Number(item.quantidadepedido);

    await client.query(
      `INSERT INTO historico_faturamentos (item_id, quantidadeFaturada, valorFaturado, dataFaturamento)
       VALUES ($1, $2, $3, $4)`,
      [id, saldoFaturavel, valorFaturadoEvento, dataFaturamento]
    );
    const updateResult = await client.query(
      `UPDATE itens_pedidos
       SET quantidadeFaturada = $1, valorFaturado = $2, dataFaturamento = $3, faturado = $4
       WHERE id = $5 RETURNING *`,
      [novaQuantidadeFaturada, novoValorFaturadoTotal, dataFaturamento, totalmenteFaturado ? 1 : 0, id]
    );
    const atualizado = updateResult.rows[0];

    await client.query('COMMIT');

    res.json({
      id: atualizado.id,
      quantidadeFaturada: atualizado.quantidadefaturada,
      valorFaturado: atualizado.valorfaturado,
      dataFaturamento: atualizado.datafaturamento,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Erro ao faturar item:', error.message);
    res.status(error.status || 500).json({ message: error.message || 'Erro ao faturar item' });
  } finally {
    client.release();
  }
});

// Fatura de uma vez o saldo pendente de TODOS os itens do pedido que já têm valor
// unitário cadastrado e saldo entregue não faturado — itens sem valor ou sem saldo são
// simplesmente pulados (não bloqueiam os demais). Mesma regra de negócio de
// PUT /itens-pedidos/:id/faturar, só que em lote e numa única transação.
app.put('/pedidos/:id/faturar', async (req, res) => {
  const pedidoId = parseInt(req.params.id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const itensResult = await client.query('SELECT * FROM itens_pedidos WHERE pedido_id = $1 FOR UPDATE', [pedidoId]);
    const itens = itensResult.rows;
    if (itens.length === 0) {
      throw Object.assign(new Error('Pedido não encontrado ou sem itens'), { status: 404 });
    }

    const dataFaturamento = formatDateToLocalISO(new Date(), 'faturar-pedido');
    const itensFaturados = [];

    for (const item of itens) {
      if (item.valorunitario === null || item.valorunitario === undefined) continue;
      const quantidadeFaturadaAtual = item.quantidadefaturada || 0;
      const saldoFaturavel = Number(item.quantidadeentregue || 0) - quantidadeFaturadaAtual;
      if (saldoFaturavel <= 0) continue;

      const valorFaturadoEvento = Number(item.valorunitario) * saldoFaturavel;
      const novaQuantidadeFaturada = quantidadeFaturadaAtual + saldoFaturavel;
      const novoValorFaturadoTotal = Number(item.valorfaturado || 0) + valorFaturadoEvento;
      const totalmenteFaturado = novaQuantidadeFaturada >= Number(item.quantidadepedido);

      await client.query(
        `INSERT INTO historico_faturamentos (item_id, quantidadeFaturada, valorFaturado, dataFaturamento)
         VALUES ($1, $2, $3, $4)`,
        [item.id, saldoFaturavel, valorFaturadoEvento, dataFaturamento]
      );
      await client.query(
        `UPDATE itens_pedidos
         SET quantidadeFaturada = $1, valorFaturado = $2, dataFaturamento = $3, faturado = $4
         WHERE id = $5`,
        [novaQuantidadeFaturada, novoValorFaturadoTotal, dataFaturamento, totalmenteFaturado ? 1 : 0, item.id]
      );
      itensFaturados.push(item.id);
    }

    if (itensFaturados.length === 0) {
      throw Object.assign(new Error(`Não há itens prontos pra faturar nessa ${empresaConfig.sigla()}`), { status: 400 });
    }

    await client.query('COMMIT');
    res.json({ itensFaturados });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Erro ao faturar pedido:', error.message);
    res.status(error.status || 500).json({ message: error.message || 'Erro ao faturar pedido' });
  } finally {
    client.release();
  }
});

// Desfaz um faturamento lançado por engano: apaga o evento do histórico e recalcula o
// cache do item (quantidadeFaturada/valorFaturado/dataFaturamento/faturado) a partir dos
// eventos que sobraram. Entregas não mudam — o saldo volta a aparecer como "a faturar".
app.delete('/historico-faturamentos/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const eventoResult = await client.query('DELETE FROM historico_faturamentos WHERE id = $1 RETURNING item_id', [id]);
    if (eventoResult.rows.length === 0) {
      throw Object.assign(new Error('Faturamento não encontrado'), { status: 404 });
    }
    const itemId = eventoResult.rows[0].item_id;

    const itemResult = await client.query('SELECT quantidadePedido FROM itens_pedidos WHERE id = $1 FOR UPDATE', [itemId]);
    const restantes = await client.query(
      `SELECT COALESCE(SUM(quantidadeFaturada), 0)::int AS quantidade,
              SUM(valorFaturado) AS valor,
              MAX(dataFaturamento) AS data
       FROM historico_faturamentos WHERE item_id = $1`,
      [itemId]
    );
    const { quantidade, valor, data } = restantes.rows[0];
    const totalmenteFaturado = quantidade > 0 && quantidade >= Number(itemResult.rows[0].quantidadepedido);

    await client.query(
      `UPDATE itens_pedidos
       SET quantidadeFaturada = $1, valorFaturado = $2, dataFaturamento = $3, faturado = $4
       WHERE id = $5`,
      [quantidade, valor, data, totalmenteFaturado ? 1 : 0, itemId]
    );

    await client.query('COMMIT');
    res.json({ id, itemId, quantidadeFaturada: quantidade });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Erro ao desfazer faturamento:', error.message);
    res.status(error.status || 500).json({ message: error.message || 'Erro ao desfazer faturamento' });
  } finally {
    client.release();
  }
});

// Mesma ideia do DELETE /historico-faturamentos/:id, só que pra OS inteira: apaga todos os
// eventos de faturamento dos itens do pedido e zera o cache de faturamento dos itens.
app.delete('/pedidos/:id/faturamentos', async (req, res) => {
  const pedidoId = parseInt(req.params.id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const itensResult = await client.query('SELECT id FROM itens_pedidos WHERE pedido_id = $1 FOR UPDATE', [pedidoId]);
    if (itensResult.rows.length === 0) {
      throw Object.assign(new Error('Pedido não encontrado ou sem itens'), { status: 404 });
    }
    const itemIds = itensResult.rows.map((i) => i.id);

    const eventosResult = await client.query('DELETE FROM historico_faturamentos WHERE item_id = ANY($1::int[])', [itemIds]);
    if (eventosResult.rowCount === 0) {
      throw Object.assign(new Error(`Essa ${empresaConfig.sigla()} não tem faturamento pra desfazer`), { status: 400 });
    }
    await client.query(
      `UPDATE itens_pedidos
       SET quantidadeFaturada = 0, valorFaturado = NULL, dataFaturamento = NULL, faturado = 0
       WHERE pedido_id = $1`,
      [pedidoId]
    );

    await client.query('COMMIT');
    res.json({ pedidoId, eventosRemovidos: eventosResult.rowCount });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Erro ao desfazer faturamento da OS:', error.message);
    res.status(error.status || 500).json({ message: error.message || `Erro ao desfazer faturamento da ${empresaConfig.sigla()}` });
  } finally {
    client.release();
  }
});

app.get('/financeiro/relatorio', async (req, res) => {
  try {
    const { cliente, inicio, fim } = req.query;
    // Cada linha é um evento de faturamento (historico_faturamentos), não o item — um item
    // faturado em duas vezes aparece duas vezes aqui, uma por evento, que é a evidência de
    // faturamento parcial que o relatório precisa mostrar.
    const condicoes = [];
    const params = [];
    if (cliente) {
      params.push(cliente);
      condicoes.push(`p.empresa = $${params.length}`);
    }
    if (inicio) {
      params.push(inicio);
      condicoes.push(`hf.dataFaturamento >= $${params.length}`);
    }
    if (fim) {
      params.push(`${fim} 23:59:59`);
      condicoes.push(`hf.dataFaturamento <= $${params.length}`);
    }
    const where = condicoes.length > 0 ? `WHERE ${condicoes.join(' AND ')}` : '';

    const itens = await db.all(
      `SELECT hf.id, hf.dataFaturamento, hf.valorFaturado, hf.quantidadeFaturada,
              SUM(hf.quantidadeFaturada) OVER (PARTITION BY hf.item_id ORDER BY hf.dataFaturamento, hf.id) AS quantidadeFaturadaAcumulada,
              ip.quantidadePedido, ip.valorUnitario, ip.codigoDesenho, ip.chicote_id,
              p.id AS pedidoId, p.empresa, p.numeroOS, p.ocCliente, p.dataEntrada
       FROM historico_faturamentos hf
       JOIN itens_pedidos ip ON ip.id = hf.item_id
       JOIN pedidos p ON p.id = ip.pedido_id
       ${where}
       ORDER BY hf.dataFaturamento DESC`,
      params
    );

    const resultado = itens.map((i) => ({
      id: i.id,
      pedidoId: i.pedidoid,
      dataFaturamento: i.datafaturamento,
      empresa: i.empresa,
      numeroOS: i.numeroos,
      ocCliente: i.occliente,
      dataEntrada: i.dataentrada,
      codigoDesenho: i.codigodesenho,
      chicoteId: i.chicote_id,
      quantidadeFaturada: i.quantidadefaturada,
      quantidadePedido: i.quantidadepedido,
      valorUnitario: i.valorunitario,
      valorFaturado: i.valorfaturado,
      parcial: Number(i.quantidadefaturadaacumulada) < Number(i.quantidadepedido),
    }));

    const totalFaturado = resultado.reduce((soma, i) => soma + Number(i.valorFaturado), 0);
    const porClienteMap = new Map();
    resultado.forEach((i) => porClienteMap.set(i.empresa, (porClienteMap.get(i.empresa) || 0) + Number(i.valorFaturado)));
    const porCliente = Array.from(porClienteMap.entries())
      .map(([empresa, total]) => ({ empresa, total }))
      .sort((a, b) => b.total - a.total);

    res.json({ itens: resultado, totalFaturado, porCliente });
  } catch (error) {
    console.error('Erro ao gerar relatório de faturamento:', error.message);
    res.status(500).json({ message: 'Erro ao gerar relatório de faturamento', error: error.message });
  }
});

// Tabela de valores dos chicotes por cliente. Não existe cadastro de preço separado: o valor
// unitário mora em cada item de pedido. Aqui junta todos os itens com valor por cliente +
// código, e o "valor atual" é o do pedido mais recente. O histórico guarda só as mudanças de
// valor (não um registro por pedido), pra dar pra ver quando o preço subiu/desceu.
app.get('/financeiro/tabela-valores', async (req, res) => {
  try {
    const linhas = await db.all(
      `SELECT ip.codigoDesenho, ip.valorUnitario, ip.chicote_id, ip.quantidadePedido,
              p.id AS pedidoId, p.empresa, p.numeroOS, p.dataEntrada,
              c.codigoDca
       FROM itens_pedidos ip
       JOIN pedidos p ON p.id = ip.pedido_id
       LEFT JOIN chicotes c ON c.id = ip.chicote_id
       WHERE ip.valorUnitario IS NOT NULL
       ORDER BY p.dataEntrada ASC, ip.id ASC`
    );

    const porChave = new Map();
    for (const l of linhas) {
      const codigo = (l.codigodesenho || '').trim();
      const chave = `${l.empresa}::${codigo.toLowerCase()}`;
      const valor = Number(l.valorunitario);
      let item = porChave.get(chave);
      if (!item) {
        item = {
          empresa: l.empresa,
          codigoDesenho: codigo,
          chicoteId: null,
          codigoDca: null,
          valorAtual: valor,
          valorMinimo: valor,
          valorMaximo: valor,
          pedidos: 0,
          quantidadeTotal: 0,
          ultimoPedidoId: null,
          ultimaOS: null,
          ultimaData: null,
          historico: [],
        };
        porChave.set(chave, item);
      }
      const ultimoHistorico = item.historico[item.historico.length - 1];
      if (!ultimoHistorico || ultimoHistorico.valor !== valor) {
        item.historico.push({ valor, data: l.dataentrada, numeroOS: l.numeroos, pedidoId: l.pedidoid });
      }
      // Linhas vêm em ordem cronológica: a última que passar aqui é a mais recente.
      item.valorAtual = valor;
      item.valorMinimo = Math.min(item.valorMinimo, valor);
      item.valorMaximo = Math.max(item.valorMaximo, valor);
      item.pedidos += 1;
      item.quantidadeTotal += Number(l.quantidadepedido) || 0;
      item.ultimoPedidoId = l.pedidoid;
      item.ultimaOS = l.numeroos;
      item.ultimaData = l.dataentrada;
      if (l.chicote_id) item.chicoteId = l.chicote_id;
      if (l.codigodca) item.codigoDca = l.codigodca;
    }

    const clientesMap = new Map();
    for (const item of porChave.values()) {
      item.historico.reverse(); // mais recente primeiro
      if (!clientesMap.has(item.empresa)) clientesMap.set(item.empresa, []);
      clientesMap.get(item.empresa).push(item);
    }
    const clientes = Array.from(clientesMap.entries())
      .map(([empresa, itens]) => ({
        empresa,
        itens: itens.sort((a, b) => a.codigoDesenho.localeCompare(b.codigoDesenho, 'pt-BR', { numeric: true })),
      }))
      .sort((a, b) => a.empresa.localeCompare(b.empresa, 'pt-BR'));

    res.json({ clientes, totalItens: porChave.size });
  } catch (error) {
    console.error('Erro ao montar tabela de valores:', error.message);
    res.status(500).json({ message: 'Erro ao montar tabela de valores', error: error.message });
  }
});

// Desfaz uma conclusão feita por engano: volta o pedido pra "andamento" (o único status
// de onde dá pra concluir). Com { desfazerEntregas: true }, também apaga as entregas que a
// conclusão lançou (ela marca todo item como 100% entregue, num lote com a mesma dataEdicao)
// e recalcula o entregue de cada item a partir das entregas que sobraram. Faturamento não muda.
app.put('/pedidos/:id/reabrir', async (req, res) => {
  const id = parseInt(req.params.id);
  const desfazerEntregas = !!req.body?.desfazerEntregas;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const result = await client.query(
      "UPDATE pedidos SET status = 'andamento', dataConclusao = NULL WHERE id = $1 AND status = 'concluido' RETURNING id",
      [id]
    );
    if (result.rows.length === 0) {
      throw Object.assign(new Error('Pedido concluído não encontrado'), { status: 404 });
    }

    let entregasRemovidas = 0;
    if (desfazerEntregas) {
      // O lote da conclusão é o mais recente do pedido; só entra a linha que é a entrega
      // total do item (o que a conclusão grava), pra não levar junto entrega parcial manual.
      const removidas = await client.query(
        `DELETE FROM historico_entregas h
         USING itens_pedidos ip
         WHERE h.item_id = ip.id
           AND h.pedido_id = $1
           AND h.quantidadeEntregue = ip.quantidadePedido
           AND h.dataEdicao = (SELECT MAX(dataEdicao) FROM historico_entregas WHERE pedido_id = $1)`,
        [id]
      );
      entregasRemovidas = removidas.rowCount;

      await client.query(
        `UPDATE itens_pedidos ip
         SET quantidadeEntregue = LEAST(ip.quantidadePedido, COALESCE(
           (SELECT SUM(h.quantidadeEntregue) FROM historico_entregas h WHERE h.item_id = ip.id), 0))
         WHERE ip.pedido_id = $1`,
        [id]
      );

      const faturadoAcimaDoEntregue = await client.query(
        'SELECT codigoDesenho FROM itens_pedidos WHERE pedido_id = $1 AND COALESCE(quantidadeFaturada, 0) > quantidadeEntregue',
        [id]
      );
      if (faturadoAcimaDoEntregue.rows.length > 0) {
        const codigos = faturadoAcimaDoEntregue.rows.map((r) => r.codigodesenho).join(', ');
        throw Object.assign(
          new Error(`Item(ns) ${codigos} já faturado(s). Desfaça o faturamento no Financeiro antes de desfazer as entregas.`),
          { status: 400 }
        );
      }
    }

    const itens = await client.query('SELECT id, quantidadeEntregue FROM itens_pedidos WHERE pedido_id = $1', [id]);
    await client.query('COMMIT');
    res.json({
      id,
      status: 'andamento',
      entregasRemovidas,
      itens: itens.rows.map((i) => ({ id: i.id, quantidadeEntregue: i.quantidadeentregue })),
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Erro ao reabrir pedido:', error.message);
    res.status(error.status || 500).json({ message: error.message || 'Erro ao reabrir pedido' });
  } finally {
    client.release();
  }
});

// Priorizar uma OS (marcar prioridade ou dar posição na fila) já a coloca em "andamento",
// mesmo sem etapa iniciada — assim ela pode ser entregue/concluída direto.
const moverPrioritarioParaAndamento = async (id) => {
  const result = await db.run(
    "UPDATE pedidos SET status = 'andamento', inicio = $2 WHERE id = $1 AND status = 'novo'",
    [id, formatDateToLocalISO(new Date(), 'priorizar')]
  );
  return result.changes > 0;
};

app.put('/pedidos/:id/prioridade', async (req, res) => {
  const id = parseInt(req.params.id);
  const { prioritario } = req.body;
  try {
    const result = await db.run('UPDATE pedidos SET prioritario = $1 WHERE id = $2', [prioritario ? 1 : 0, id]);
    if (result.changes === 0) {
      return res.status(404).json({ message: 'Pedido não encontrado' });
    }
    let foiParaAndamento = false;
    if (prioritario) {
      foiParaAndamento = await moverPrioritarioParaAndamento(id);
      const pedido = await db.get('SELECT empresa, numeroOS FROM pedidos WHERE id = $1', [id]);
      await criarNotificacao({
        tipo: 'pcp_prioridade',
        titulo: `${empresaConfig.sigla()} ${pedido.numeroos} marcada como prioritária`,
        mensagem: pedido.empresa,
        rota: '/priorizar-producao',
      });
    }
    res.json({ id, prioritario: !!prioritario, foiParaAndamento });
  } catch (error) {
    console.error('Erro ao atualizar prioridade do pedido:', error.message);
    res.status(500).json({ message: 'Erro ao atualizar prioridade do pedido', error: error.message });
  }
});

app.put('/pedidos/:id/ordem-prioridade', async (req, res) => {
  const id = parseInt(req.params.id);
  const { ordemPrioridade } = req.body;
  try {
    const result = await db.run('UPDATE pedidos SET ordemPrioridade = $1 WHERE id = $2', [ordemPrioridade ?? null, id]);
    if (result.changes === 0) {
      return res.status(404).json({ message: 'Pedido não encontrado' });
    }
    let foiParaAndamento = false;
    if (ordemPrioridade != null) {
      foiParaAndamento = await moverPrioritarioParaAndamento(id);
      const pedido = await db.get('SELECT empresa, numeroOS FROM pedidos WHERE id = $1', [id]);
      await criarNotificacao({
        tipo: 'pcp_prioridade',
        titulo: `Ordem de prioridade da ${empresaConfig.sigla()} ${pedido.numeroos} alterada`,
        mensagem: `${pedido.empresa} — posição ${ordemPrioridade}`,
        rota: '/priorizar-producao',
      });
    }
    res.json({ id, ordemPrioridade: ordemPrioridade ?? null, foiParaAndamento });
  } catch (error) {
    console.error('Erro ao atualizar ordem de prioridade:', error.message);
    res.status(500).json({ message: 'Erro ao atualizar ordem de prioridade', error: error.message });
  }
});

app.post('/chicotes/import/preview', upload.array('arquivos'), async (req, res) => {
  try {
    const arquivos = req.files || [];
    if (arquivos.length === 0) {
      return res.status(400).json({ message: 'Nenhum arquivo enviado.' });
    }

    const resultados = [];
    for (const arquivo of arquivos) {
      let parsed;
      try {
        parsed = parseChicoteWorkbook(arquivo.buffer, arquivo.originalname);
      } catch (parseErr) {
        resultados.push({
          arquivo: arquivo.originalname,
          erroLeitura: parseErr.message,
        });
        continue;
      }

      let existente = false;
      let chicoteIdExistente = null;
      if (parsed.chicote.cliente && parsed.chicote.codigoItemCliente) {
        const row = await db.get(
          'SELECT id FROM chicotes WHERE cliente = $1 AND codigoItemCliente = $2',
          [parsed.chicote.cliente, parsed.chicote.codigoItemCliente]
        );
        if (row) {
          existente = true;
          chicoteIdExistente = row.id;
        }
      }

      resultados.push({ ...parsed, existente, chicoteIdExistente });
    }

    res.json({ resultados });
  } catch (error) {
    console.error('Erro ao analisar arquivos de chicote:', error.message, 'Stack:', error.stack);
    res.status(500).json({ message: 'Erro ao analisar arquivos', error: error.message, stack: error.stack });
  }
});

app.post('/chicotes/import/confirm', async (req, res) => {
  const { itens } = req.body;
  if (!Array.isArray(itens) || itens.length === 0) {
    return res.status(400).json({ message: 'Nenhum item para importar.' });
  }

  const resultados = [];
  const agora = formatDateToLocalISO(new Date(), 'import-chicote');

  for (const item of itens) {
    const { arquivo, chicote, etapas } = item;
    const client = await pool.connect();
    try {
      if (!chicote || !chicote.cliente || !chicote.codigoItemCliente) {
        throw new Error('Cliente e código do item cliente são obrigatórios.');
      }

      await client.query('BEGIN');

      const upsertSql = `
        INSERT INTO chicotes (cliente, codigoItemCliente, codigoDca, arquivoOrigem, criadoEm, atualizadoEm)
        VALUES ($1, $2, $3, $4, $5, $5)
        ON CONFLICT (cliente, codigoItemCliente)
        DO UPDATE SET codigoDca = $3, arquivoOrigem = $4, atualizadoEm = $5
        RETURNING id
      `;
      const upsertResult = await client.query(upsertSql, [
        chicote.cliente,
        chicote.codigoItemCliente,
        chicote.codigoDca || null,
        arquivo || null,
        agora,
      ]);
      const chicoteId = upsertResult.rows[0].id;

      await client.query('DELETE FROM etapas_chicote WHERE chicote_id = $1', [chicoteId]);

      const etapaSql = `
        INSERT INTO etapas_chicote (chicote_id, ordem, nome, setor, quemTexto, colaboradores, instrucoes)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `;
      for (const etapa of etapas || []) {
        await client.query(etapaSql, [
          chicoteId,
          etapa.ordem,
          etapa.nome,
          etapa.setor || null,
          etapa.quemTexto || null,
          etapa.colaboradores,
          etapa.instrucoes || null,
        ]);
      }

      await client.query('COMMIT');
      resultados.push({ arquivo, sucesso: true, chicoteId });
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Erro ao importar chicote:', arquivo, error.message);
      resultados.push({ arquivo, sucesso: false, erro: error.message });
    } finally {
      client.release();
    }
  }

  res.json({ resultados });
});

app.post('/desenhos/importar-zip', uploadZip.single('arquivo'), async (req, res) => {
  try {
    const arquivoZip = req.file;
    if (!arquivoZip) {
      return res.status(400).json({ message: 'Nenhum arquivo .zip enviado.' });
    }

    let zip;
    try {
      zip = new AdmZip(arquivoZip.buffer);
    } catch (zipErr) {
      return res.status(400).json({ message: 'Não foi possível ler o arquivo .zip.', error: zipErr.message });
    }

    const chicotes = await db.all('SELECT id, cliente, codigoItemCliente FROM chicotes');
    const chaveChicote = (cliente, codigo) => `${(cliente || '').trim().toLowerCase()}::${(codigo || '').trim().toLowerCase()}`;
    const chicotesPorChave = new Map(chicotes.map((c) => [chaveChicote(c.cliente, c.codigoitemcliente), c.id]));
    // Fallback pra zip sem pasta por cliente: se o código do arquivo bate com um único
    // chicote em toda a base, vincula mesmo assim (é o caso de reimportar/atualizar um
    // desenho já existente sem recriar a estrutura de pastas).
    const chicotesPorCodigo = new Map();
    chicotes.forEach((c) => {
      const chave = (c.codigoitemcliente || '').trim().toLowerCase();
      if (!chicotesPorCodigo.has(chave)) chicotesPorCodigo.set(chave, []);
      chicotesPorCodigo.get(chave).push({ id: c.id, cliente: c.cliente });
    });

    const agora = formatDateToLocalISO(new Date(), 'importar-desenhos');
    const entradas = zip.getEntries().filter((e) => !e.isDirectory);

    let importados = 0;
    let vinculados = 0;
    const arquivosSemVinculo = [];
    const ignorados = [];

    for (const entrada of entradas) {
      const partes = entrada.entryName.split('/').filter(Boolean);
      const nomeArquivo = partes[partes.length - 1];

      if (!nomeArquivo || nomeArquivo.startsWith('.') || partes.some((p) => p.startsWith('__MACOSX'))) {
        continue;
      }

      const cliente = partes.length >= 2 ? partes[0] : null;
      const ext = path.extname(nomeArquivo);
      const codigoArquivo = path.basename(nomeArquivo, ext);
      const conteudo = entrada.getData();

      if (!conteudo || conteudo.length === 0) {
        ignorados.push({ arquivo: entrada.entryName, motivo: 'Arquivo vazio' });
        continue;
      }

      let clienteFinal = cliente || '(sem pasta)';
      let chicoteId = cliente ? chicotesPorChave.get(chaveChicote(cliente, codigoArquivo)) || null : null;
      if (!chicoteId && !cliente) {
        const candidatos = chicotesPorCodigo.get(codigoArquivo.trim().toLowerCase()) || [];
        if (candidatos.length === 1) {
          chicoteId = candidatos[0].id;
          clienteFinal = candidatos[0].cliente;
        }
      }

      if (chicoteId) {
        // Reimportação do mesmo código pro mesmo chicote: arquiva a versão anterior
        // em vez de deixar as duas como "atuais".
        await db.run(
          `UPDATE desenhos_chicote SET ativo = false
           WHERE chicote_id = $1 AND LOWER(codigoArquivo) = LOWER($2) AND ativo = true`,
          [chicoteId, codigoArquivo]
        );
      }

      await db.run(
        `INSERT INTO desenhos_chicote (chicote_id, cliente, codigoArquivo, nomeArquivo, tipoArquivo, tamanho, conteudo, criadoEm, ativo)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)`,
        [chicoteId, clienteFinal, codigoArquivo, nomeArquivo, ext.replace('.', '').toLowerCase() || null, conteudo.length, conteudo, agora]
      );

      importados += 1;
      if (chicoteId) {
        vinculados += 1;
      } else {
        arquivosSemVinculo.push({ arquivo: nomeArquivo, cliente: clienteFinal });
      }
    }

    res.json({
      totalArquivos: entradas.length,
      importados,
      vinculados,
      semVinculo: arquivosSemVinculo.length,
      arquivosSemVinculo,
      ignorados,
    });
  } catch (error) {
    console.error('Erro ao importar desenhos:', error.message, error.stack);
    res.status(500).json({ message: 'Erro ao importar desenhos', error: error.message });
  }
});

app.post('/desenhos/importar-arquivos', uploadDesenhos.array('arquivos'), async (req, res) => {
  try {
    const arquivos = req.files || [];
    if (arquivos.length === 0) {
      return res.status(400).json({ message: 'Nenhum arquivo enviado.' });
    }
    const clienteInformado = (req.body.cliente || '').trim() || null;

    const chicotes = await db.all('SELECT id, cliente, codigoItemCliente FROM chicotes');
    const chaveChicote = (cliente, codigo) => `${(cliente || '').trim().toLowerCase()}::${(codigo || '').trim().toLowerCase()}`;
    const chicotesPorChave = new Map(chicotes.map((c) => [chaveChicote(c.cliente, c.codigoitemcliente), c.id]));
    const chicotesPorCodigo = new Map();
    chicotes.forEach((c) => {
      const chave = (c.codigoitemcliente || '').trim().toLowerCase();
      if (!chicotesPorCodigo.has(chave)) chicotesPorCodigo.set(chave, []);
      chicotesPorCodigo.get(chave).push({ id: c.id, cliente: c.cliente });
    });

    const agora = formatDateToLocalISO(new Date(), 'importar-desenhos-arquivos');
    let importados = 0;
    let vinculados = 0;
    const arquivosSemVinculo = [];

    for (const arquivo of arquivos) {
      const ext = path.extname(arquivo.originalname);
      const codigoArquivo = path.basename(arquivo.originalname, ext);
      const conteudo = arquivo.buffer;
      if (!conteudo || conteudo.length === 0) continue;

      let clienteFinal = clienteInformado || '(sem pasta)';
      let chicoteId = clienteInformado ? chicotesPorChave.get(chaveChicote(clienteInformado, codigoArquivo)) || null : null;
      if (!chicoteId && !clienteInformado) {
        const candidatos = chicotesPorCodigo.get(codigoArquivo.trim().toLowerCase()) || [];
        if (candidatos.length === 1) {
          chicoteId = candidatos[0].id;
          clienteFinal = candidatos[0].cliente;
        }
      }

      if (chicoteId) {
        await db.run(
          `UPDATE desenhos_chicote SET ativo = false
           WHERE chicote_id = $1 AND LOWER(codigoArquivo) = LOWER($2) AND ativo = true`,
          [chicoteId, codigoArquivo]
        );
      }

      await db.run(
        `INSERT INTO desenhos_chicote (chicote_id, cliente, codigoArquivo, nomeArquivo, tipoArquivo, tamanho, conteudo, criadoEm, ativo)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)`,
        [chicoteId, clienteFinal, codigoArquivo, arquivo.originalname, ext.replace('.', '').toLowerCase() || null, conteudo.length, conteudo, agora]
      );

      importados += 1;
      if (chicoteId) {
        vinculados += 1;
      } else {
        arquivosSemVinculo.push({ arquivo: arquivo.originalname, cliente: clienteFinal });
      }
    }

    res.json({
      totalArquivos: arquivos.length,
      importados,
      vinculados,
      semVinculo: arquivosSemVinculo.length,
      arquivosSemVinculo,
    });
  } catch (error) {
    console.error('Erro ao importar desenhos (arquivos avulsos):', error.message, error.stack);
    res.status(500).json({ message: 'Erro ao importar desenhos', error: error.message });
  }
});

app.get('/desenhos', async (req, res) => {
  try {
    const { chicoteId, cliente, vinculado, ativo } = req.query;
    const params = [];
    const condicoes = [];
    if (chicoteId) {
      params.push(parseInt(chicoteId));
      condicoes.push(`chicote_id = $${params.length}`);
    }
    if (cliente) {
      params.push(cliente);
      if (vinculado === 'false') {
        // Inclui os órfãos importados sem pasta de cliente (zip sem estrutura de pastas),
        // senão eles ficam invisíveis pra sempre e nunca aparecem pra vincular manualmente.
        condicoes.push(`(cliente = $${params.length} OR cliente = '(sem pasta)')`);
      } else {
        condicoes.push(`cliente = $${params.length}`);
      }
    }
    if (vinculado === 'false') {
      condicoes.push('chicote_id IS NULL');
    } else if (vinculado === 'true') {
      condicoes.push('chicote_id IS NOT NULL');
    }
    if (ativo === 'true') {
      condicoes.push('ativo = true');
    } else if (ativo === 'false') {
      condicoes.push('ativo = false');
    }
    const where = condicoes.length ? `WHERE ${condicoes.join(' AND ')}` : '';
    const desenhos = await db.all(
      `SELECT id, chicote_id, cliente, codigoArquivo, nomeArquivo, tipoArquivo, tamanho, criadoEm, ativo
       FROM desenhos_chicote ${where} ORDER BY cliente, codigoArquivo, criadoEm DESC`,
      params
    );
    res.json(desenhos.map((d) => ({
      id: d.id,
      chicoteId: d.chicote_id,
      cliente: d.cliente,
      codigoArquivo: d.codigoarquivo,
      nomeArquivo: d.nomearquivo,
      tipoArquivo: d.tipoarquivo,
      tamanho: d.tamanho,
      criadoEm: d.criadoem,
      ativo: d.ativo,
    })));
  } catch (error) {
    console.error('Erro ao listar desenhos:', error.message);
    res.status(500).json({ message: 'Erro ao listar desenhos', error: error.message });
  }
});

app.get('/desenhos/:id/arquivo', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const desenho = await db.get(
      'SELECT nomeArquivo, tipoArquivo, conteudo FROM desenhos_chicote WHERE id = $1',
      [id]
    );
    if (!desenho) {
      return res.status(404).json({ message: 'Desenho não encontrado' });
    }
    const mime = MIME_POR_EXTENSAO[(desenho.tipoarquivo || '').toLowerCase()] || 'application/octet-stream';
    const nomeSanitizado = desenho.nomearquivo.replace(/"/g, '');
    res.setHeader('Content-Type', mime);
    res.setHeader(
      'Content-Disposition',
      `inline; filename="${nomeSanitizado}"; filename*=UTF-8''${encodeURIComponent(desenho.nomearquivo)}`
    );
    res.send(desenho.conteudo);
  } catch (error) {
    console.error('Erro ao baixar desenho:', error.message);
    res.status(500).json({ message: 'Erro ao baixar desenho', error: error.message });
  }
});

app.put('/desenhos/:id/vincular', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { chicoteId } = req.body;
    const desenho = await db.get('SELECT id, codigoArquivo FROM desenhos_chicote WHERE id = $1', [id]);
    if (!desenho) {
      return res.status(404).json({ message: 'Desenho não encontrado' });
    }
    if (chicoteId) {
      const chicote = await db.get('SELECT id FROM chicotes WHERE id = $1', [chicoteId]);
      if (!chicote) {
        return res.status(404).json({ message: 'Chicote não encontrado' });
      }
      // Vincular manualmente também supera qualquer versão anterior do mesmo código
      // já vinculada a esse chicote, mandando ela pro histórico.
      await db.run(
        `UPDATE desenhos_chicote SET ativo = false
         WHERE chicote_id = $1 AND LOWER(codigoArquivo) = LOWER($2) AND id != $3 AND ativo = true`,
        [chicoteId, desenho.codigoarquivo, id]
      );
    }
    await db.run('UPDATE desenhos_chicote SET chicote_id = $1, ativo = true WHERE id = $2', [chicoteId || null, id]);
    res.json({ sucesso: true });
  } catch (error) {
    console.error('Erro ao vincular desenho:', error.message);
    res.status(500).json({ message: 'Erro ao vincular desenho', error: error.message });
  }
});

app.delete('/desenhos/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const resultado = await db.run('DELETE FROM desenhos_chicote WHERE id = $1', [id]);
    if (resultado.changes === 0) {
      return res.status(404).json({ message: 'Desenho não encontrado' });
    }
    res.json({ sucesso: true });
  } catch (error) {
    console.error('Erro ao remover desenho:', error.message);
    res.status(500).json({ message: 'Erro ao remover desenho', error: error.message });
  }
});

app.post('/chicotes', async (req, res) => {
  const { cliente, codigoItemCliente, codigoDca, tempoIdeal } = req.body;
  if (!cliente || !cliente.trim() || !codigoItemCliente || !codigoItemCliente.trim()) {
    return res.status(400).json({ message: 'Cliente e código do item cliente são obrigatórios.' });
  }
  try {
    const clienteFinal = cliente.trim();
    const codigoFinal = codigoItemCliente.trim();
    const existente = await db.get(
      'SELECT id FROM chicotes WHERE cliente = $1 AND codigoItemCliente = $2',
      [clienteFinal, codigoFinal]
    );
    if (existente) {
      return res.status(409).json({ message: 'Já existe um chicote com esse código pra esse cliente.', id: existente.id });
    }
    const agora = formatDateToLocalISO(new Date(), 'criar-chicote');
    const row = await db.get(
      `INSERT INTO chicotes (cliente, codigoItemCliente, codigoDca, tempoIdeal, criadoEm, atualizadoEm)
       VALUES ($1, $2, $3, $4, $5, $5) RETURNING id`,
      [clienteFinal, codigoFinal, codigoDca || null, tempoIdeal === '' || tempoIdeal == null ? null : tempoIdeal, agora]
    );
    res.status(201).json({
      id: row.id,
      cliente: clienteFinal,
      codigoItemCliente: codigoFinal,
      codigoDca: codigoDca || null,
      tempoIdeal: tempoIdeal === '' || tempoIdeal == null ? null : tempoIdeal,
    });
  } catch (error) {
    console.error('Erro ao criar chicote:', error.message);
    res.status(500).json({ message: 'Erro ao criar chicote', error: error.message });
  }
});

app.get('/chicotes/clientes', async (req, res) => {
  try {
    const rows = await db.all('SELECT cliente, COUNT(*)::int AS total FROM chicotes GROUP BY cliente ORDER BY cliente');
    res.json(rows.map((r) => ({ cliente: r.cliente, total: r.total })));
  } catch (error) {
    console.error('Erro ao listar clientes de chicotes:', error.message);
    res.status(500).json({ message: 'Erro ao listar clientes de chicotes', error: error.message });
  }
});

app.get('/chicotes', async (req, res) => {
  try {
    const { cliente } = req.query;
    const params = [];
    let where = '';
    if (cliente) {
      params.push(cliente);
      where = 'WHERE cliente = $1';
    }
    const chicotes = await db.all(
      `SELECT id, cliente, codigoItemCliente, codigoDca, tempoIdeal FROM chicotes ${where} ORDER BY cliente, codigoItemCliente`,
      params
    );
    const etapaCounts = await db.all('SELECT chicote_id, COUNT(*)::int AS total FROM etapas_chicote GROUP BY chicote_id');
    const etapaCountMap = new Map(etapaCounts.map((e) => [e.chicote_id, e.total]));
    const execucaoCounts = await db.all(
      `SELECT ec.chicote_id, COUNT(*)::int AS total
       FROM execucoes_etapa ex
       JOIN etapas_chicote ec ON ec.id = ex.etapa_chicote_id
       WHERE ex.status = 'concluido'
       GROUP BY ec.chicote_id`
    );
    const execucaoCountMap = new Map(execucaoCounts.map((e) => [e.chicote_id, e.total]));
    res.json(chicotes.map((c) => ({
      id: c.id,
      cliente: c.cliente,
      codigoItemCliente: c.codigoitemcliente,
      codigoDca: c.codigodca,
      tempoIdeal: c.tempoideal,
      temEtapas: (etapaCountMap.get(c.id) || 0) > 0,
      totalExecucoes: execucaoCountMap.get(c.id) || 0,
    })));
  } catch (error) {
    console.error('Erro ao listar chicotes:', error.message);
    res.status(500).json({ message: 'Erro ao listar chicotes', error: error.message });
  }
});

app.get('/chicotes/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const chicote = await db.get('SELECT id, cliente, codigoItemCliente, codigoDca, tempoIdeal FROM chicotes WHERE id = $1', [id]);
    if (!chicote) {
      return res.status(404).json({ message: 'Chicote não encontrado' });
    }
    const etapas = await db.all(
      'SELECT id, ordem, nome, setor, quemTexto, instrucoes, tempoIdeal FROM etapas_chicote WHERE chicote_id = $1 ORDER BY ordem',
      [id]
    );
    const itensVinculados = await db.all(
      `SELECT ip.id, ip.codigoDesenho, p.empresa, p.numeroOS, p.status
       FROM itens_pedidos ip
       JOIN pedidos p ON p.id = ip.pedido_id
       WHERE ip.chicote_id = $1
       ORDER BY p.empresa, p.numeroOS`,
      [id]
    );
    const desenhos = await db.all(
      'SELECT id, nomeArquivo, tipoArquivo, tamanho, criadoEm, ativo, codigoArquivo FROM desenhos_chicote WHERE chicote_id = $1 ORDER BY ativo DESC, criadoEm DESC',
      [id]
    );
    res.json({
      id: chicote.id,
      cliente: chicote.cliente,
      codigoItemCliente: chicote.codigoitemcliente,
      codigoDca: chicote.codigodca,
      tempoIdeal: chicote.tempoideal,
      etapas: etapas.map((e) => ({
        id: e.id,
        ordem: e.ordem,
        nome: e.nome,
        setor: e.setor,
        quemTexto: e.quemtexto,
        instrucoes: e.instrucoes,
        tempoIdeal: e.tempoideal,
      })),
      itensVinculados: itensVinculados.map((i) => ({
        id: i.id,
        codigoDesenho: i.codigodesenho,
        empresa: i.empresa,
        numeroOS: i.numeroos,
        status: i.status,
      })),
      desenhos: desenhos.map((d) => ({
        id: d.id,
        nomeArquivo: d.nomearquivo,
        tipoArquivo: d.tipoarquivo,
        tamanho: d.tamanho,
        criadoEm: d.criadoem,
        ativo: d.ativo,
        codigoArquivo: d.codigoarquivo,
      })),
    });
  } catch (error) {
    console.error('Erro ao buscar chicote:', error.message);
    res.status(500).json({ message: 'Erro ao buscar chicote', error: error.message });
  }
});

app.put('/chicotes/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const { codigoItemCliente, codigoDca, tempoIdeal } = req.body;
  if (!codigoItemCliente || !codigoItemCliente.trim()) {
    return res.status(400).json({ message: 'Código do item cliente é obrigatório.' });
  }
  try {
    const agora = formatDateToLocalISO(new Date(), 'editar-chicote');
    const result = await db.run(
      'UPDATE chicotes SET codigoItemCliente = $1, codigoDca = $2, tempoIdeal = $3, atualizadoEm = $4 WHERE id = $5',
      [codigoItemCliente, codigoDca || null, tempoIdeal === '' || tempoIdeal === undefined ? null : tempoIdeal, agora, id]
    );
    if (result.changes === 0) {
      return res.status(404).json({ message: 'Chicote não encontrado' });
    }
    res.json({ id, codigoItemCliente, codigoDca: codigoDca || null, tempoIdeal: tempoIdeal ?? null });
  } catch (error) {
    console.error('Erro ao editar chicote:', error.message);
    res.status(500).json({ message: 'Erro ao editar chicote', error: error.message });
  }
});

// Recalcula o tempoIdeal do chicote e de cada etapa a partir das execuções concluídas.
// Usada tanto pelo endpoint manual (botão "recalcular" na tela do chicote) quanto pelo
// gatilho automático que roda toda vez que um item termina todas as suas etapas.
async function calcularMediaTemposChicote(chicoteId) {
  const chicote = await db.get('SELECT id FROM chicotes WHERE id = $1', [chicoteId]);
  if (!chicote) {
    return { ok: false, status: 404, message: 'Chicote não encontrado' };
  }

  const etapas = await db.all('SELECT id FROM etapas_chicote WHERE chicote_id = $1', [chicoteId]);
  if (etapas.length === 0) {
    return { ok: false, status: 400, message: 'Esse chicote não tem etapas cadastradas.' };
  }
  const etapaIds = etapas.map((e) => e.id);

  const itens = await db.all(
    'SELECT id, pedido_id, quantidadePedido FROM itens_pedidos WHERE chicote_id = $1',
    [chicoteId]
  );
  if (itens.length === 0) {
    return { ok: false, status: 400, message: 'Nenhum item de pedido vinculado a esse chicote ainda.' };
  }
  const itemIds = itens.map((i) => i.id);
  const itemMap = new Map(itens.map((i) => [i.id, i]));

  const execucoes = await db.all(
    `SELECT item_pedido_id, etapa_chicote_id, colaborador_id, tempoAcumulado, dataConclusao
     FROM execucoes_etapa
     WHERE item_pedido_id = ANY($1::int[]) AND etapa_chicote_id = ANY($2::int[]) AND status = 'concluido'`,
    [itemIds, etapaIds]
  );

  // Tempo de uma etapa = média entre os colaboradores que a executaram
  // (cada um registra seu próprio tempo; com 1 só colaborador, a "média" é o próprio tempo dele).
  const tempoMedioEtapa = (execsDaEtapa) =>
    execsDaEtapa.reduce((soma, ex) => soma + (Number(ex.tempoacumulado) || 0), 0) / execsDaEtapa.length;

  const porItem = new Map();
  execucoes.forEach((ex) => {
    if (!porItem.has(ex.item_pedido_id)) porItem.set(ex.item_pedido_id, new Map());
    const mapaEtapas = porItem.get(ex.item_pedido_id);
    if (!mapaEtapas.has(ex.etapa_chicote_id)) mapaEtapas.set(ex.etapa_chicote_id, []);
    mapaEtapas.get(ex.etapa_chicote_id).push(ex);
  });

  const candidatosPorPedido = new Map();
  porItem.forEach((mapaEtapas, itemPedidoId) => {
    const completo = etapaIds.every((eid) => mapaEtapas.has(eid));
    if (!completo) return;
    const item = itemMap.get(itemPedidoId);
    const todasExecucoes = Array.from(mapaEtapas.values()).flat();
    const conclusaoMaisRecente = Math.max(...todasExecucoes.map((ex) => new Date(ex.dataconclusao).getTime()));
    const candidato = {
      itemPedidoId,
      pedidoId: item.pedido_id,
      quantidadePedido: item.quantidadepedido,
      conclusaoMaisRecente,
      etapaTempos: mapaEtapas,
    };
    const existente = candidatosPorPedido.get(item.pedido_id);
    if (!existente || candidato.conclusaoMaisRecente > existente.conclusaoMaisRecente) {
      candidatosPorPedido.set(item.pedido_id, candidato);
    }
  });

  const candidatosOrdenados = Array.from(candidatosPorPedido.values())
    .sort((a, b) => b.conclusaoMaisRecente - a.conclusaoMaisRecente);

  const validos = [];
  for (const candidato of candidatosOrdenados) {
    if (validos.length >= 5) break;
    const qtd = Number(candidato.quantidadePedido);
    if (!qtd || qtd <= 0 || isNaN(qtd)) continue;
    validos.push(candidato);
  }

  if (validos.length === 0) {
    return { ok: false, status: 400, message: 'Não há execuções concluídas suficientes desse chicote para calcular a média.' };
  }

  let somaTotalPorUnidade = 0;
  const somaEtapaPorUnidade = new Map(etapaIds.map((eid) => [eid, 0]));

  validos.forEach((candidato) => {
    const qtd = Number(candidato.quantidadePedido);
    let totalSegundos = 0;
    etapaIds.forEach((eid) => {
      const tempoEtapa = tempoMedioEtapa(candidato.etapaTempos.get(eid));
      totalSegundos += tempoEtapa;
      somaEtapaPorUnidade.set(eid, somaEtapaPorUnidade.get(eid) + tempoEtapa / qtd);
    });
    somaTotalPorUnidade += totalSegundos / qtd;
  });

  const paraMinutos = (segundos) => Math.round((segundos / 60) * 10) / 10;
  const mediaTotalMin = paraMinutos(somaTotalPorUnidade / validos.length);
  const mediasEtapas = etapaIds.map((eid) => ({
    id: eid,
    tempoIdeal: paraMinutos(somaEtapaPorUnidade.get(eid) / validos.length),
  }));

  const agora = formatDateToLocalISO(new Date(), 'media-tempos-chicote');
  await db.run('UPDATE chicotes SET tempoIdeal = $1, atualizadoEm = $2 WHERE id = $3', [mediaTotalMin, agora, chicoteId]);
  for (const m of mediasEtapas) {
    await db.run('UPDATE etapas_chicote SET tempoIdeal = $1 WHERE id = $2', [m.tempoIdeal, m.id]);
  }

  const pedidosUsados = await db.all(
    'SELECT id, empresa, numeroOS FROM pedidos WHERE id = ANY($1::int[])',
    [validos.map((v) => v.pedidoId)]
  );

  return {
    ok: true,
    data: {
      tempoIdeal: mediaTotalMin,
      etapas: mediasEtapas,
      execucoesUsadas: validos.length,
      pedidos: pedidosUsados.map((p) => ({ empresa: p.empresa, numeroOS: p.numeroos })),
    },
  };
}

// Um item está completo quando toda etapa do chicote tem quantidade produzida suficiente
// (ou, pra chicotes sem quantidade definida, ao menos uma execução concluída).
async function itemEstaCompleto(itemPedidoId, chicoteId, quantidadePedido) {
  if (!chicoteId) return false;
  const etapas = await db.all('SELECT id FROM etapas_chicote WHERE chicote_id = $1', [chicoteId]);
  if (etapas.length === 0) return false;
  const execs = await db.all(
    `SELECT etapa_chicote_id, quantidadeProduzida FROM execucoes_etapa
     WHERE item_pedido_id = $1 AND etapa_chicote_id = ANY($2::int[]) AND status = 'concluido'`,
    [itemPedidoId, etapas.map((e) => e.id)]
  );
  const qtd = Number(quantidadePedido) || 0;
  return etapas.every((etapa) => {
    const execsDaEtapa = execs.filter((ex) => ex.etapa_chicote_id === etapa.id);
    if (execsDaEtapa.length === 0) return false;
    if (qtd <= 0) return true;
    const produzida = execsDaEtapa.reduce((soma, ex) => soma + (Number(ex.quantidadeproduzida) || 0), 0);
    return produzida >= qtd;
  });
}

// Dispara o recálculo de média assim que a conclusão de uma etapa fecha todas as etapas
// do item — sem isso, o tempoIdeal do chicote só atualizava com o clique manual de
// "recalcular" na tela do chicote, o que deixava o "tempo por chicote" sumido na prática.
async function recalcularMediaSeItemCompleto(itemPedidoId) {
  try {
    const item = await db.get('SELECT chicote_id, quantidadePedido FROM itens_pedidos WHERE id = $1', [itemPedidoId]);
    if (!item?.chicote_id) return;
    const completo = await itemEstaCompleto(itemPedidoId, item.chicote_id, item.quantidadepedido);
    if (!completo) return;
    await calcularMediaTemposChicote(item.chicote_id);
  } catch (error) {
    console.error('Erro ao recalcular média de tempos após conclusão de etapa:', error.message);
  }
}

app.post('/chicotes/:id/calcular-media-tempos', async (req, res) => {
  const chicoteId = parseInt(req.params.id);
  try {
    const resultado = await calcularMediaTemposChicote(chicoteId);
    if (!resultado.ok) {
      return res.status(resultado.status).json({ message: resultado.message });
    }
    res.json(resultado.data);
  } catch (error) {
    console.error('Erro ao calcular média de tempos do chicote:', error.message);
    res.status(500).json({ message: 'Erro ao calcular média de tempos do chicote', error: error.message });
  }
});

app.get('/etapas-chicote/:etapaId/colaboradores', async (req, res) => {
  const etapaId = parseInt(req.params.etapaId);
  try {
    const etapa = await db.get(
      `SELECT ec.id, ec.nome, ec.chicote_id, c.cliente, c.codigoItemCliente
       FROM etapas_chicote ec JOIN chicotes c ON c.id = ec.chicote_id
       WHERE ec.id = $1`,
      [etapaId]
    );
    if (!etapa) {
      return res.status(404).json({ message: 'Etapa não encontrada' });
    }

    const execucoes = await db.all(
      `SELECT ex.colaborador_id, ex.tempoAcumulado, col.nome AS colaboradorNome, col.matricula
       FROM execucoes_etapa ex
       JOIN colaboradores col ON col.id = ex.colaborador_id
       WHERE ex.etapa_chicote_id = $1 AND ex.status = 'concluido'`,
      [etapaId]
    );

    const porColaborador = new Map();
    execucoes.forEach((ex) => {
      if (!porColaborador.has(ex.colaborador_id)) {
        porColaborador.set(ex.colaborador_id, {
          colaboradorId: ex.colaborador_id,
          colaboradorNome: ex.colaboradornome,
          matricula: ex.matricula,
          tempos: [],
        });
      }
      porColaborador.get(ex.colaborador_id).tempos.push(Number(ex.tempoacumulado) || 0);
    });

    const ranking = Array.from(porColaborador.values())
      .map((c) => ({
        colaboradorId: c.colaboradorId,
        colaboradorNome: c.colaboradorNome,
        matricula: c.matricula,
        execucoes: c.tempos.length,
        tempoMedioSegundos: Math.round(c.tempos.reduce((soma, t) => soma + t, 0) / c.tempos.length),
      }))
      .sort((a, b) => a.tempoMedioSegundos - b.tempoMedioSegundos);

    res.json({
      etapa: {
        id: etapa.id,
        nome: etapa.nome,
        chicoteId: etapa.chicote_id,
        cliente: etapa.cliente,
        codigoItemCliente: etapa.codigoitemcliente,
      },
      ranking,
    });
  } catch (error) {
    console.error('Erro ao listar ranking de colaboradores da etapa:', error.message);
    res.status(500).json({ message: 'Erro ao listar ranking de colaboradores da etapa', error: error.message });
  }
});

app.get('/etapas-chicote/:etapaId/colaboradores/:colaboradorId', async (req, res) => {
  const etapaId = parseInt(req.params.etapaId);
  const colaboradorId = parseInt(req.params.colaboradorId);
  try {
    const etapa = await db.get(
      `SELECT ec.id, ec.nome, ec.chicote_id, c.cliente, c.codigoItemCliente
       FROM etapas_chicote ec JOIN chicotes c ON c.id = ec.chicote_id
       WHERE ec.id = $1`,
      [etapaId]
    );
    if (!etapa) {
      return res.status(404).json({ message: 'Etapa não encontrada' });
    }
    const colaborador = await db.get('SELECT id, nome, matricula FROM colaboradores WHERE id = $1', [colaboradorId]);
    if (!colaborador) {
      return res.status(404).json({ message: 'Colaborador não encontrado' });
    }

    const execucoes = await db.all(
      `SELECT ex.id, ex.inicio, ex.dataConclusao, ex.tempoAcumulado, ex.quantidadeProduzida, p.id AS pedidoId, p.empresa, p.numeroOS
       FROM execucoes_etapa ex
       JOIN itens_pedidos ip ON ip.id = ex.item_pedido_id
       JOIN pedidos p ON p.id = ip.pedido_id
       WHERE ex.etapa_chicote_id = $1 AND ex.colaborador_id = $2 AND ex.status = 'concluido'
       ORDER BY ex.dataConclusao DESC`,
      [etapaId, colaboradorId]
    );

    const tempos = execucoes.map((ex) => Number(ex.tempoacumulado) || 0);
    const tempoMedioSegundos = tempos.length > 0
      ? Math.round(tempos.reduce((soma, t) => soma + t, 0) / tempos.length)
      : null;

    res.json({
      etapa: {
        id: etapa.id,
        nome: etapa.nome,
        chicoteId: etapa.chicote_id,
        cliente: etapa.cliente,
        codigoItemCliente: etapa.codigoitemcliente,
      },
      colaborador: { id: colaborador.id, nome: colaborador.nome, matricula: colaborador.matricula },
      tempoMedioSegundos,
      execucoes: execucoes.map((ex) => ({
        id: ex.id,
        pedidoId: ex.pedidoid,
        empresa: ex.empresa,
        numeroOS: ex.numeroos,
        inicio: ex.inicio,
        dataConclusao: ex.dataconclusao,
        tempoSegundos: Math.round(Number(ex.tempoacumulado) || 0),
        quantidadeProduzida: Number(ex.quantidadeproduzida) || 0,
      })),
    });
  } catch (error) {
    console.error('Erro ao listar execuções do colaborador na etapa:', error.message);
    res.status(500).json({ message: 'Erro ao listar execuções do colaborador na etapa', error: error.message });
  }
});

app.get('/chicotes/:id/relatorio-tempos', async (req, res) => {
  const chicoteId = parseInt(req.params.id);
  const TOLERANCIA = 0.10;
  try {
    const chicote = await db.get('SELECT id, cliente, codigoItemCliente, tempoIdeal FROM chicotes WHERE id = $1', [chicoteId]);
    if (!chicote) {
      return res.status(404).json({ message: 'Chicote não encontrado' });
    }

    const tempoIdealSegundos = chicote.tempoideal != null ? Math.round(Number(chicote.tempoideal) * 60) : null;

    const etapas = await db.all('SELECT id FROM etapas_chicote WHERE chicote_id = $1', [chicoteId]);
    const etapaIds = etapas.map((e) => e.id);

    const itens = await db.all(
      `SELECT ip.id, ip.pedido_id, ip.quantidadePedido, p.empresa, p.numeroOS, p.status
       FROM itens_pedidos ip JOIN pedidos p ON p.id = ip.pedido_id
       WHERE ip.chicote_id = $1`,
      [chicoteId]
    );

    const respostaBase = {
      chicote: {
        id: chicote.id,
        cliente: chicote.cliente,
        codigoItemCliente: chicote.codigoitemcliente,
        tempoIdealMinutos: chicote.tempoideal,
        tempoIdealSegundos,
      },
      toleranciaPercentual: TOLERANCIA * 100,
      execucoes: [],
    };

    if (etapaIds.length === 0 || itens.length === 0) {
      return res.json(respostaBase);
    }

    const itemIds = itens.map((i) => i.id);
    const execucoes = await db.all(
      `SELECT item_pedido_id, etapa_chicote_id, tempoAcumulado, status, dataConclusao, quantidadeProduzida
       FROM execucoes_etapa
       WHERE item_pedido_id = ANY($1::int[]) AND etapa_chicote_id = ANY($2::int[])`,
      [itemIds, etapaIds]
    );

    const resultado = itens
      .map((item) => {
        const qtd = Number(item.quantidadepedido) || 0;
        if (!qtd || qtd <= 0) return null;

        const execucoesDoItem = execucoes.filter((ex) => ex.item_pedido_id === item.id);
        let todasConcluidas = true;
        let somaTempoPorPeca = 0;
        let quantidadeProduzidaTotal = 0;
        let conclusaoMaisRecente = null;
        etapaIds.forEach((eid) => {
          const concluidas = execucoesDoItem.filter((ex) => ex.etapa_chicote_id === eid && ex.status === 'concluido');
          // Uma etapa só conta como concluída quando a soma das peças produzidas nela
          // (podem ser várias execuções parciais, do mesmo colaborador ou de outros)
          // atinge a quantidade total pedida do item.
          const qtdProduzidaEtapa = concluidas.reduce((soma, ex) => soma + (Number(ex.quantidadeproduzida) || 0), 0);
          if (qtdProduzidaEtapa < qtd) {
            todasConcluidas = false;
            return;
          }
          const tempoTotalEtapa = concluidas.reduce((soma, ex) => soma + (Number(ex.tempoacumulado) || 0), 0);
          somaTempoPorPeca += tempoTotalEtapa / qtdProduzidaEtapa;
          quantidadeProduzidaTotal = Math.max(quantidadeProduzidaTotal, qtdProduzidaEtapa);
          concluidas.forEach((ex) => {
            if (ex.dataconclusao && (!conclusaoMaisRecente || ex.dataconclusao > conclusaoMaisRecente)) {
              conclusaoMaisRecente = ex.dataconclusao;
            }
          });
        });
        if (!todasConcluidas) return null;

        const tempoRealSegundos = Math.round(somaTempoPorPeca);
        let classificacao = null;
        if (tempoIdealSegundos != null) {
          const limiteInferior = tempoIdealSegundos * (1 - TOLERANCIA);
          const limiteSuperior = tempoIdealSegundos * (1 + TOLERANCIA);
          classificacao = tempoRealSegundos > limiteSuperior ? 'acima' : tempoRealSegundos < limiteInferior ? 'abaixo' : 'dentro';
        }

        return {
          itemPedidoId: item.id,
          pedidoId: item.pedido_id,
          empresa: item.empresa,
          numeroOS: item.numeroos,
          statusPedido: item.status,
          quantidadePedido: qtd,
          quantidadeProduzida: Math.min(quantidadeProduzidaTotal, qtd),
          tempoRealSegundos,
          dataConclusao: conclusaoMaisRecente,
          classificacao,
        };
      })
      .filter(Boolean)
      .sort((a, b) => (b.dataConclusao || '').localeCompare(a.dataConclusao || ''));

    respostaBase.execucoes = resultado;
    res.json(respostaBase);
  } catch (error) {
    console.error('Erro ao gerar relatório de tempos do chicote:', error.message);
    res.status(500).json({ message: 'Erro ao gerar relatório de tempos do chicote', error: error.message });
  }
});

app.post('/chicotes/:id/etapas', async (req, res) => {
  const chicoteId = parseInt(req.params.id);
  const { nome, setor, quemTexto, instrucoes, tempoIdeal } = req.body;
  if (!nome || !nome.trim()) {
    return res.status(400).json({ message: 'Nome da etapa é obrigatório.' });
  }
  try {
    const chicote = await db.get('SELECT id FROM chicotes WHERE id = $1', [chicoteId]);
    if (!chicote) {
      return res.status(404).json({ message: 'Chicote não encontrado' });
    }
    const ultima = await db.get('SELECT COALESCE(MAX(ordem), 0) AS maxOrdem FROM etapas_chicote WHERE chicote_id = $1', [chicoteId]);
    const proximaOrdem = (Number(ultima.maxordem) || 0) + 1;
    const etapa = await db.get(
      `INSERT INTO etapas_chicote (chicote_id, ordem, nome, setor, quemTexto, instrucoes, tempoIdeal)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [chicoteId, proximaOrdem, nome.trim(), setor || null, quemTexto || null, instrucoes || null, tempoIdeal === '' || tempoIdeal === undefined ? null : tempoIdeal]
    );
    res.status(201).json({
      id: etapa.id,
      ordem: etapa.ordem,
      nome: etapa.nome,
      setor: etapa.setor,
      quemTexto: etapa.quemtexto,
      instrucoes: etapa.instrucoes,
      tempoIdeal: etapa.tempoideal,
    });
  } catch (error) {
    console.error('Erro ao adicionar etapa:', error.message);
    res.status(500).json({ message: 'Erro ao adicionar etapa', error: error.message });
  }
});

// Copia o passo a passo inteiro de outro chicote (modelo parecido) pra esse, em vez de
// cadastrar etapa por etapa do zero. As etapas copiadas entram depois das que já existem.
app.post('/chicotes/:id/etapas/copiar', async (req, res) => {
  const chicoteId = parseInt(req.params.id);
  const origemChicoteId = parseInt(req.body?.origemChicoteId);
  if (!origemChicoteId) {
    return res.status(400).json({ message: 'origemChicoteId é obrigatório.' });
  }
  if (origemChicoteId === chicoteId) {
    return res.status(400).json({ message: 'Escolha um chicote diferente pra copiar.' });
  }
  try {
    const chicote = await db.get('SELECT id FROM chicotes WHERE id = $1', [chicoteId]);
    if (!chicote) {
      return res.status(404).json({ message: 'Chicote não encontrado' });
    }
    const etapasOrigem = await db.all(
      'SELECT nome, setor, quemTexto, instrucoes, tempoIdeal FROM etapas_chicote WHERE chicote_id = $1 ORDER BY ordem',
      [origemChicoteId]
    );
    if (etapasOrigem.length === 0) {
      return res.status(400).json({ message: 'O chicote de origem não tem etapas cadastradas.' });
    }
    const ultima = await db.get('SELECT COALESCE(MAX(ordem), 0) AS maxOrdem FROM etapas_chicote WHERE chicote_id = $1', [chicoteId]);
    let proximaOrdem = (Number(ultima.maxordem) || 0) + 1;
    for (const etapa of etapasOrigem) {
      await db.run(
        `INSERT INTO etapas_chicote (chicote_id, ordem, nome, setor, quemTexto, instrucoes, tempoIdeal)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [chicoteId, proximaOrdem, etapa.nome, etapa.setor, etapa.quemtexto, etapa.instrucoes, etapa.tempoideal]
      );
      proximaOrdem += 1;
    }
    res.status(201).json({ copiadas: etapasOrigem.length });
  } catch (error) {
    console.error('Erro ao copiar etapas:', error.message);
    res.status(500).json({ message: 'Erro ao copiar etapas', error: error.message });
  }
});

app.put('/etapas-chicote/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const { nome, setor, quemTexto, instrucoes, tempoIdeal, ordem } = req.body;
  if (!nome || !nome.trim()) {
    return res.status(400).json({ message: 'Nome da etapa é obrigatório.' });
  }
  try {
    const result = await db.run(
      `UPDATE etapas_chicote SET nome = $1, setor = $2, quemTexto = $3, instrucoes = $4, tempoIdeal = $5, ordem = COALESCE($6, ordem)
       WHERE id = $7`,
      [nome.trim(), setor || null, quemTexto || null, instrucoes || null, tempoIdeal === '' || tempoIdeal === undefined ? null : tempoIdeal, ordem ?? null, id]
    );
    if (result.changes === 0) {
      return res.status(404).json({ message: 'Etapa não encontrada' });
    }
    res.json({ id });
  } catch (error) {
    console.error('Erro ao editar etapa:', error.message);
    res.status(500).json({ message: 'Erro ao editar etapa', error: error.message });
  }
});

app.put('/etapas-chicote/:id/mover', async (req, res) => {
  const id = parseInt(req.params.id);
  const { direcao } = req.body;
  if (direcao !== 'cima' && direcao !== 'baixo') {
    return res.status(400).json({ message: 'Direção inválida. Use "cima" ou "baixo".' });
  }
  try {
    const etapa = await db.get('SELECT * FROM etapas_chicote WHERE id = $1', [id]);
    if (!etapa) {
      return res.status(404).json({ message: 'Etapa não encontrada' });
    }
    const vizinha = direcao === 'cima'
      ? await db.get('SELECT * FROM etapas_chicote WHERE chicote_id = $1 AND ordem < $2 ORDER BY ordem DESC LIMIT 1', [etapa.chicote_id, etapa.ordem])
      : await db.get('SELECT * FROM etapas_chicote WHERE chicote_id = $1 AND ordem > $2 ORDER BY ordem ASC LIMIT 1', [etapa.chicote_id, etapa.ordem]);
    if (!vizinha) {
      return res.status(400).json({ message: 'Essa etapa já está na ponta da lista.' });
    }
    await db.run('UPDATE etapas_chicote SET ordem = $1 WHERE id = $2', [vizinha.ordem, etapa.id]);
    await db.run('UPDATE etapas_chicote SET ordem = $1 WHERE id = $2', [etapa.ordem, vizinha.id]);
    res.json({ id, ordem: vizinha.ordem });
  } catch (error) {
    console.error('Erro ao mover etapa:', error.message);
    res.status(500).json({ message: 'Erro ao mover etapa', error: error.message });
  }
});

app.delete('/etapas-chicote/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const result = await db.run('DELETE FROM etapas_chicote WHERE id = $1', [id]);
    if (result.changes === 0) {
      return res.status(404).json({ message: 'Etapa não encontrada' });
    }
    res.json({ id });
  } catch (error) {
    console.error('Erro ao remover etapa:', error.message);
    res.status(500).json({ message: 'Erro ao remover etapa', error: error.message });
  }
});

// Exclui TODAS as etapas de um chicote. Cuidado: execucoes_etapa tem ON DELETE CASCADE na
// etapa, então apagar as etapas apaga junto o histórico de tempos dos colaboradores. Por isso:
// - se alguma etapa está em andamento agora, recusa (alguém está produzindo);
// - se existe histórico de execuções, responde 409 com a contagem e só apaga quando o
//   frontend reenviar com ?incluirHistorico=true (depois de uma segunda confirmação).
app.delete('/chicotes/:id/etapas', async (req, res) => {
  const chicoteId = parseInt(req.params.id);
  const incluirHistorico = req.query.incluirHistorico === 'true';
  try {
    const chicote = await db.get('SELECT id FROM chicotes WHERE id = $1', [chicoteId]);
    if (!chicote) {
      return res.status(404).json({ message: 'Chicote não encontrado' });
    }
    const contagem = await db.get(
      `SELECT
         (SELECT COUNT(*) FROM etapas_chicote WHERE chicote_id = $1) AS totalEtapas,
         COUNT(ex.id) AS totalExecucoes,
         COUNT(ex.id) FILTER (WHERE ex.status = 'em_andamento') AS emAndamento
       FROM execucoes_etapa ex
       JOIN etapas_chicote e ON e.id = ex.etapa_chicote_id
       WHERE e.chicote_id = $1`,
      [chicoteId]
    );
    const totalEtapas = Number(contagem.totaletapas) || 0;
    const totalExecucoes = Number(contagem.totalexecucoes) || 0;
    const emAndamento = Number(contagem.emandamento) || 0;

    if (totalEtapas === 0) {
      return res.json({ removidas: 0 });
    }
    if (emAndamento > 0) {
      return res.status(409).json({
        message: `Não dá pra excluir: ${emAndamento} etapa(s) desse chicote estão em andamento agora. Conclua ou pause antes.`,
        emAndamento,
      });
    }
    if (totalExecucoes > 0 && !incluirHistorico) {
      return res.status(409).json({
        message: 'Esse chicote tem histórico de execuções que será apagado junto.',
        requerConfirmacaoHistorico: true,
        totalEtapas,
        totalExecucoes,
      });
    }

    // A trava de "em andamento" vai também no próprio DELETE, pra não apagar se alguém
    // iniciou uma etapa entre a contagem acima e agora.
    const resultado = await db.run(
      `DELETE FROM etapas_chicote WHERE chicote_id = $1
       AND NOT EXISTS (
         SELECT 1 FROM execucoes_etapa ex
         JOIN etapas_chicote e ON e.id = ex.etapa_chicote_id
         WHERE e.chicote_id = $1 AND ex.status = 'em_andamento'
       )`,
      [chicoteId]
    );
    if (resultado.changes === 0) {
      return res.status(409).json({ message: 'Uma etapa desse chicote acabou de ser iniciada. Tente de novo depois.' });
    }
    res.json({ removidas: resultado.changes, execucoesRemovidas: totalExecucoes });
  } catch (error) {
    console.error('Erro ao excluir todas as etapas:', error.message);
    res.status(500).json({ message: 'Erro ao excluir etapas', error: error.message });
  }
});

// Rotina de carga inicial: garante que todo item de pedido novo/andamento
// já tenha um chicote correspondente (criando um vazio se ainda não existir
// nenhum pra aquele cliente+código). Idempotente — só mexe em itens sem
// chicote_id, então pode ser rodada de novo sem duplicar nada. Não é um
// gatilho automático permanente: daqui pra frente o vínculo é sempre manual.
app.post('/chicotes/sincronizar-pedidos-existentes', async (req, res) => {
  try {
    const itens = await db.all(`
      SELECT ip.id, ip.codigoDesenho, p.empresa
      FROM itens_pedidos ip
      JOIN pedidos p ON p.id = ip.pedido_id
      WHERE p.status IN ('novo', 'andamento') AND ip.chicote_id IS NULL
    `);
    const chicotes = await db.all('SELECT id, cliente, codigoItemCliente FROM chicotes');
    const normaliza = (s) => String(s || '').trim().toUpperCase();
    const agora = formatDateToLocalISO(new Date(), 'sincronizar-chicotes');

    let criados = 0;
    let ignorados = 0;
    for (const item of itens) {
      if (!item.codigodesenho || !item.codigodesenho.trim()) {
        ignorados++;
        continue;
      }
      let chicote = chicotes.find(
        (c) => normaliza(c.cliente) === normaliza(item.empresa) && normaliza(c.codigoitemcliente) === normaliza(item.codigodesenho)
      );
      if (!chicote) {
        const novo = await db.get(
          `INSERT INTO chicotes (cliente, codigoItemCliente, criadoEm, atualizadoEm)
           VALUES ($1, $2, $3, $3) RETURNING id, cliente, codigoItemCliente`,
          [item.empresa, item.codigodesenho, agora]
        );
        chicote = { id: novo.id, cliente: novo.cliente, codigoitemcliente: novo.codigoitemcliente };
        chicotes.push(chicote);
        criados++;
      }
      await db.run('UPDATE itens_pedidos SET chicote_id = $1 WHERE id = $2', [chicote.id, item.id]);
    }

    res.json({ itensProcessados: itens.length, chicotesCriados: criados, itensIgnorados: ignorados });
  } catch (error) {
    console.error('Erro ao sincronizar chicotes:', error.message);
    res.status(500).json({ message: 'Erro ao sincronizar chicotes', error: error.message });
  }
});

app.get('/itens-pedidos', async (req, res) => {
  try {
    const itens = await db.all(`
      SELECT ip.id, ip.pedido_id, ip.codigoDesenho, ip.chicote_id, ip.prioritario,
             p.empresa, p.numeroOS, p.status
      FROM itens_pedidos ip
      JOIN pedidos p ON p.id = ip.pedido_id
      WHERE p.status IN ('novo', 'andamento')
      ORDER BY p.empresa, p.numeroOS
    `);
    const chicotes = await db.all('SELECT id, cliente, codigoItemCliente, codigoDca FROM chicotes');

    const normaliza = (s) => String(s || '').trim().toUpperCase();
    const paraChicoteResumo = (c) => (c ? { id: c.id, codigoItemCliente: c.codigoitemcliente, codigoDca: c.codigodca } : null);

    const resultado = itens.map((item) => {
      const chicoteVinculado = item.chicote_id ? chicotes.find((c) => c.id === item.chicote_id) : null;

      let chicoteSugerido = null;
      if (!item.chicote_id) {
        chicoteSugerido = chicotes.find(
          (c) => normaliza(c.cliente) === normaliza(item.empresa) && normaliza(c.codigoitemcliente) === normaliza(item.codigodesenho)
        ) || null;
      }

      return {
        id: item.id,
        pedidoId: item.pedido_id,
        empresa: item.empresa,
        numeroOS: item.numeroos,
        status: item.status,
        codigoDesenho: item.codigodesenho,
        prioritario: item.prioritario === 1 || item.prioritario === true,
        chicoteId: item.chicote_id,
        chicoteVinculado: paraChicoteResumo(chicoteVinculado),
        chicoteSugerido: paraChicoteResumo(chicoteSugerido),
      };
    });

    res.json(resultado);
  } catch (error) {
    console.error('Erro ao listar itens de pedido:', error.message);
    res.status(500).json({ message: 'Erro ao listar itens de pedido', error: error.message });
  }
});

app.put('/itens-pedidos/:id/chicote', async (req, res) => {
  const id = parseInt(req.params.id);
  const { chicoteId } = req.body;
  try {
    const result = await db.run('UPDATE itens_pedidos SET chicote_id = $1 WHERE id = $2', [chicoteId || null, id]);
    if (result.changes === 0) {
      return res.status(404).json({ message: 'Item de pedido não encontrado' });
    }
    res.json({ id, chicoteId: chicoteId || null });
  } catch (error) {
    console.error('Erro ao vincular chicote:', error.message);
    res.status(500).json({ message: 'Erro ao vincular chicote', error: error.message });
  }
});

app.put('/itens-pedidos/:id/nova-previsao', async (req, res) => {
  const id = parseInt(req.params.id);
  const { novaPrevisaoEntrega } = req.body;
  const valor = novaPrevisaoEntrega ? String(novaPrevisaoEntrega) : null;
  if (valor && !/^\d{4}-\d{2}-\d{2}$/.test(valor)) {
    return res.status(400).json({ message: 'Data inválida (esperado AAAA-MM-DD)' });
  }
  try {
    const result = await db.run('UPDATE itens_pedidos SET novaPrevisaoEntrega = $1 WHERE id = $2', [valor, id]);
    if (result.changes === 0) {
      return res.status(404).json({ message: 'Item de pedido não encontrado' });
    }
    res.json({ id, novaPrevisaoEntrega: valor });
  } catch (error) {
    console.error('Erro ao salvar nova previsão de entrega:', error.message);
    res.status(500).json({ message: 'Erro ao salvar nova previsão de entrega', error: error.message });
  }
});

app.get('/ordens-producao', async (req, res) => {
  const colaboradorId = parseInt(req.query.colaboradorId);
  if (!colaboradorId) {
    return res.status(400).json({ message: 'colaboradorId é obrigatório.' });
  }
  try {
    const pedidos = await db.all(`
      SELECT id, empresa, numeroOS, status, ordemPrioridade
      FROM pedidos
      WHERE prioritario = 1 AND status IN ('novo', 'andamento')
      ORDER BY ordemPrioridade ASC NULLS LAST, empresa, numeroOS
    `);

    if (pedidos.length === 0) {
      return res.json([]);
    }

    const pedidoIds = pedidos.map((p) => p.id);
    const itens = await db.all(
      'SELECT id, pedido_id, codigoDesenho, quantidadePedido, chicote_id FROM itens_pedidos WHERE pedido_id = ANY($1::int[]) AND chicote_id IS NOT NULL',
      [pedidoIds]
    );

    if (itens.length === 0) {
      return res.json(pedidos.map((p) => ({
        id: p.id,
        empresa: p.empresa,
        numeroOS: p.numeroos,
        status: p.status,
        ordemPrioridade: p.ordemprioridade,
        itens: [],
      })));
    }

    const chicoteIds = [...new Set(itens.map((i) => i.chicote_id))];
    const itemIds = itens.map((i) => i.id);

    const chicotes = await db.all(
      'SELECT id, tempoIdeal FROM chicotes WHERE id = ANY($1::int[])',
      [chicoteIds]
    );
    const chicoteTempoIdealMap = new Map(chicotes.map((c) => [c.id, c.tempoideal]));

    const etapas = await db.all(
      'SELECT id, chicote_id, ordem, nome, setor, quemTexto, colaboradores, instrucoes FROM etapas_chicote WHERE chicote_id = ANY($1::int[]) ORDER BY ordem',
      [chicoteIds]
    );
    const execucoes = await db.all(
      `SELECT ex.*, col.nome AS colaboradorNome FROM execucoes_etapa ex
       JOIN colaboradores col ON col.id = ex.colaborador_id
       WHERE ex.item_pedido_id = ANY($1::int[])`,
      [itemIds]
    );

    // Nome da(s) outra(s) etapa(s) mescladas no mesmo grupo/cronômetro, pra mostrar
    // "mesclada com X" na tela sem o front precisar cruzar isso na mão.
    const etapaNomePorId = new Map(etapas.map((e) => [e.id, e.nome]));
    const etapaIdsPorGrupo = new Map();
    execucoes.forEach((ex) => {
      if (!ex.grupoexecucaoid) return;
      if (!etapaIdsPorGrupo.has(ex.grupoexecucaoid)) etapaIdsPorGrupo.set(ex.grupoexecucaoid, new Set());
      etapaIdsPorGrupo.get(ex.grupoexecucaoid).add(ex.etapa_chicote_id);
    });
    const mescladaComDe = (ex) => {
      if (!ex.grupoexecucaoid) return [];
      const ids = etapaIdsPorGrupo.get(ex.grupoexecucaoid) || new Set();
      return Array.from(ids).filter((eid) => eid !== ex.etapa_chicote_id).map((eid) => etapaNomePorId.get(eid)).filter(Boolean);
    };

    const calcularExecucao = (exec) => {
      if (!exec) return null;
      const base = Math.round(Number(exec.tempoacumulado) || 0);
      if (exec.status === 'em_andamento') {
        return {
          id: exec.id,
          status: exec.status,
          tempoAcumuladoBase: base,
          referenciaInicio: exec.datapausada || exec.inicio,
          mescladaCom: mescladaComDe(exec),
        };
      }
      return { id: exec.id, status: exec.status, tempoAcumulado: base, mescladaCom: mescladaComDe(exec) };
    };

    const calcularExecucaoAtual = (exec) => {
      if (!exec) return null;
      const base = Math.round(Number(exec.tempoacumulado) || 0);
      const comum = { id: exec.id, status: exec.status, colaboradorId: exec.colaborador_id, colaboradorNome: exec.colaboradornome, mescladaCom: mescladaComDe(exec) };
      if (exec.status === 'em_andamento') {
        return { ...comum, tempoAcumuladoBase: base, referenciaInicio: exec.datapausada || exec.inicio };
      }
      return { ...comum, tempoAcumulado: base };
    };

    const resultado = pedidos.map((pedido) => ({
      id: pedido.id,
      empresa: pedido.empresa,
      numeroOS: pedido.numeroos,
      status: pedido.status,
      ordemPrioridade: pedido.ordemprioridade,
      itens: itens
        .filter((item) => item.pedido_id === pedido.id)
        .map((item) => {
          const qtd = Number(item.quantidadepedido) || 0;
          const etapasDoItem = etapas
            .filter((e) => e.chicote_id === item.chicote_id)
            .map((e) => {
              const execucoesDaEtapa = execucoes
                .filter((ex) => ex.item_pedido_id === item.id && ex.etapa_chicote_id === e.id)
                .sort((a, b) => b.id - a.id);
              // "Minha execução" só conta se ainda estiver ativa (em_andamento/pausada) — uma
              // execução já concluída não deve esconder o botão de iniciar se a etapa ainda
              // não bateu a quantidade total (permite reabrir pra fazer o restante).
              const minhaExecucao = execucoesDaEtapa.find(
                (ex) => ex.colaborador_id === colaboradorId && ex.status !== 'concluido'
              );
              const execucaoMaisRecente = execucoesDaEtapa[0];
              const concluidas = execucoesDaEtapa.filter((ex) => ex.status === 'concluido');
              const quantidadeProduzidaBruta = concluidas.reduce((soma, ex) => soma + (Number(ex.quantidadeproduzida) || 0), 0);
              // Vários colaboradores podem concluir a mesma etapa (dividindo o lote ou, por
              // engano, registrando a quantidade total de novo). O total exibido/usado pro
              // "restante" nunca passa da quantidade pedida do item, senão duas pessoas
              // registrando "20" numa etapa de 20 peças mostraria 40/20.
              const quantidadeProduzida = qtd > 0 ? Math.min(quantidadeProduzidaBruta, qtd) : quantidadeProduzidaBruta;
              const quantidadeRestante = qtd > 0 ? Math.max(0, qtd - quantidadeProduzida) : null;
              const concluida = qtd > 0 ? quantidadeProduzida >= qtd : concluidas.length > 0;
              // Tempo da etapa = média entre os colaboradores que a concluíram
              // (cada um registra seu próprio tempo; com 1 só, a "média" é o tempo dele mesmo).
              const tempoMedioConcluido = concluidas.length > 0
                ? concluidas.reduce((soma, ex) => soma + (Number(ex.tempoacumulado) || 0), 0) / concluidas.length
                : null;
              // Todas as execuções da etapa (qualquer colaborador, qualquer status), pra mostrar
              // todo mundo que trabalhou/está trabalhando na mesma etapa, não só a mais recente.
              const execucoesEtapa = execucoesDaEtapa.map((ex) => ({
                ...calcularExecucaoAtual(ex),
                quantidadeProduzida: ex.status === 'concluido' ? Number(ex.quantidadeproduzida) || 0 : null,
              }));
              return {
                id: e.id,
                ordem: e.ordem,
                nome: e.nome,
                setor: e.setor,
                quemTexto: e.quemtexto,
                colaboradores: e.colaboradores,
                instrucoes: e.instrucoes,
                minhaExecucao: calcularExecucao(minhaExecucao),
                execucaoAtual: calcularExecucaoAtual(execucaoMaisRecente),
                execucoes: execucoesEtapa,
                concluida,
                quantidadeProduzida,
                quantidadeRestante,
                tempoMedioConcluido,
              };
            });
          const todasConcluidas = etapasDoItem.length > 0 && etapasDoItem.every((e) => e.concluida);
          const tempoTotalReal = todasConcluidas && qtd > 0
            ? Math.round(etapasDoItem.reduce((soma, e) => soma + e.tempoMedioConcluido, 0) / qtd)
            : null;
          return {
            id: item.id,
            codigoDesenho: item.codigodesenho,
            quantidadePedido: item.quantidadepedido,
            chicoteId: item.chicote_id,
            tempoIdeal: chicoteTempoIdealMap.get(item.chicote_id) ?? null,
            tempoTotalReal,
            etapas: etapasDoItem.map(({ tempoMedioConcluido, ...resto }) => resto),
          };
        }),
    }));

    res.json(resultado);
  } catch (error) {
    console.error('Erro ao listar ordens de produção:', error.message);
    res.status(500).json({ message: 'Erro ao listar ordens de produção', error: error.message });
  }
});

app.post('/execucoes-etapa/iniciar', async (req, res) => {
  const { itemPedidoId, etapaChicoteId, colaboradorId, etapaChicoteIdMesclada } = req.body;
  if (!itemPedidoId || !etapaChicoteId || !colaboradorId) {
    return res.status(400).json({ message: 'itemPedidoId, etapaChicoteId e colaboradorId são obrigatórios.' });
  }
  if (etapaChicoteIdMesclada && Number(etapaChicoteIdMesclada) === Number(etapaChicoteId)) {
    return res.status(400).json({ message: 'Selecione uma etapa diferente pra mesclar.' });
  }
  const client = await pool.connect();
  let execucao, execucaoMesclada = null, etapaMesclada = null, itemInfo, agora, resultadoStatusChanges = 0;
  try {
    await client.query('BEGIN');
    // Trava por colaborador dentro da transação: serializa cliques duplos/retries de rede que
    // mandam dois /iniciar quase juntos pro mesmo colaborador. Sem isso, as duas requisições
    // passam pela checagem de "já tem etapa em andamento" antes de qualquer uma ter inserido,
    // e criam duas execuções em_andamento ao mesmo tempo pra mesma pessoa — foi o que aconteceu
    // com o Ivandro na OS 968: ele pausou uma das duas gêmeas, e a outra (0s) ficou esquecida
    // em_andamento, bloqueando ele de iniciar qualquer coisa nova sem aparecer em lugar nenhum.
    await client.query('SELECT pg_advisory_xact_lock($1)', [Number(colaboradorId)]);

    const emAndamentoResult = await client.query(
      "SELECT id FROM execucoes_etapa WHERE colaborador_id = $1 AND status = 'em_andamento'",
      [colaboradorId]
    );
    if (emAndamentoResult.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: 'Você já está executando outra etapa. Pause ou conclua antes de iniciar essa.' });
    }

    // Vários colaboradores podem executar a mesma etapa ao mesmo tempo, cada um
    // registrando seu próprio tempo (o tempo da etapa vira a média entre eles).
    // Não há mais bloqueio por causa de outro colaborador já estar/ter estado nessa etapa.

    const itemInfoResult = await client.query(
      `SELECT ip.id, ip.pedido_id, ip.codigoDesenho, ip.quantidadePedido, ip.chicote_id, p.empresa, p.numeroOS
       FROM itens_pedidos ip JOIN pedidos p ON p.id = ip.pedido_id
       WHERE ip.id = $1`,
      [itemPedidoId]
    );
    itemInfo = itemInfoResult.rows[0];
    if (!itemInfo) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Item do pedido não encontrado.' });
    }
    const qtdPedido = Number(itemInfo.quantidadepedido) || 0;

    const checarQuantidadeDisponivel = async (etapaId) => {
      const produzidasResult = await client.query(
        `SELECT COALESCE(SUM(quantidadeProduzida), 0) AS total FROM execucoes_etapa
         WHERE item_pedido_id = $1 AND etapa_chicote_id = $2 AND status = 'concluido'`,
        [itemPedidoId, etapaId]
      );
      return !(qtdPedido > 0 && Number(produzidasResult.rows[0].total) >= qtdPedido);
    };

    if (!(await checarQuantidadeDisponivel(etapaChicoteId))) {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: 'Essa etapa já produziu a quantidade total desse item.' });
    }

    if (etapaChicoteIdMesclada) {
      const etapaMescladaResult = await client.query('SELECT id, chicote_id, nome FROM etapas_chicote WHERE id = $1', [etapaChicoteIdMesclada]);
      etapaMesclada = etapaMescladaResult.rows[0];
      if (!etapaMesclada) {
        await client.query('ROLLBACK');
        return res.status(404).json({ message: 'Etapa pra mesclar não encontrada.' });
      }
      if (etapaMesclada.chicote_id !== itemInfo.chicote_id) {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'A etapa mesclada precisa ser do mesmo chicote.' });
      }
      if (!(await checarQuantidadeDisponivel(etapaChicoteIdMesclada))) {
        await client.query('ROLLBACK');
        return res.status(409).json({ message: 'A etapa mesclada já produziu a quantidade total desse item.' });
      }
    }

    agora = formatDateToLocalISO(new Date(), 'iniciar-etapa');
    const execucaoResult = await client.query(
      `INSERT INTO execucoes_etapa (item_pedido_id, etapa_chicote_id, colaborador_id, status, inicio, tempoAcumulado)
       VALUES ($1, $2, $3, 'em_andamento', $4, 0) RETURNING id`,
      [itemPedidoId, etapaChicoteId, colaboradorId, agora]
    );
    execucao = execucaoResult.rows[0];

    if (etapaMesclada) {
      const execucaoMescladaResult = await client.query(
        `INSERT INTO execucoes_etapa (item_pedido_id, etapa_chicote_id, colaborador_id, status, inicio, tempoAcumulado, grupoExecucaoId)
         VALUES ($1, $2, $3, 'em_andamento', $4, 0, $5) RETURNING id`,
        [itemPedidoId, etapaChicoteIdMesclada, colaboradorId, agora, execucao.id]
      );
      execucaoMesclada = execucaoMescladaResult.rows[0];
      await client.query('UPDATE execucoes_etapa SET grupoExecucaoId = id WHERE id = $1', [execucao.id]);
    }

    // Move o pedido pra "andamento" logo após gravar a execução, antes de qualquer
    // efeito colateral best-effort (notificação/push/e-mail). Se algo depois disso
    // falhar (ex: blip de conexão), a etapa fica registrada como iniciada mas o pedido
    // já mudou de status — evita o pedido ficar preso em "novo" com produção rolando.
    const statusUpdateResult = await client.query(
      "UPDATE pedidos SET status = 'andamento', inicio = $2 WHERE id = $1 AND status = 'novo'",
      [itemInfo.pedido_id, agora]
    );
    resultadoStatusChanges = statusUpdateResult.rowCount;

    await client.query('COMMIT');
    await abrirTrechos([execucao.id, execucaoMesclada?.id], agora);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Erro ao iniciar etapa:', error.message);
    return res.status(500).json({ message: 'Erro ao iniciar etapa', error: error.message });
  } finally {
    client.release();
  }

  // Efeitos colaterais best-effort (notificação/push/e-mail) — fora da transação de propósito,
  // já commitada acima, então um erro aqui não desfaz a execução nem o status do pedido.
  const item = itemInfo;
  try {
    const [colaborador, etapa] = await Promise.all([
      db.get('SELECT nome FROM colaboradores WHERE id = $1', [colaboradorId]),
      db.get('SELECT nome FROM etapas_chicote WHERE id = $1', [etapaChicoteId]),
    ]);
    await criarNotificacao({
      tipo: 'etapa_iniciada',
      titulo: etapaMesclada
        ? `${colaborador?.nome || 'Colaborador'} iniciou "${etapa?.nome || 'etapa'}" mesclada com "${etapaMesclada.nome}"`
        : `${colaborador?.nome || 'Colaborador'} iniciou "${etapa?.nome || 'etapa'}"`,
      mensagem: `${itemInfo.empresa} — ${empresaConfig.sigla()} ${itemInfo.numeroos} · ${itemInfo.codigodesenho}`,
      rota: '/',
    });

    if (resultadoStatusChanges > 0) {
      try {
        const pedido = await db.get('SELECT * FROM pedidos WHERE id = $1', [item.pedido_id]);
        const itensDoPedido = await db.all('SELECT * FROM itens_pedidos WHERE pedido_id = $1', [item.pedido_id]);
        const pedidoFormatado = {
          empresa: pedido.empresa,
          numeroOS: pedido.numeroos,
          dataEntrada: pedido.dataentrada,
          previsaoEntrega: pedido.previsaoentrega,
          responsavel: pedido.responsavel,
          status: pedido.status,
          inicio: converterFormatoData(pedido.inicio),
          tempo: 0,
          pausado: false,
          tempoPausado: 0,
        };
        const itensFormatados = itensDoPedido.map((i) => ({
          codigoDesenho: i.codigodesenho,
          quantidadePedido: i.quantidadepedido,
          quantidadeEntregue: i.quantidadeentregue,
        }));
        const emailText = montarEmail(pedidoFormatado, itensFormatados, 'Pedido movido para Em Andamento — colaborador iniciou a produção.', []);
        const destinatarios = empresaConfig.destinatariosAlerta();
        for (const destinatario of destinatarios) {
          await transporter.sendMail({
            ...empresaConfig.remetente(),
            to: destinatario,
            subject: `Atualização de Pedido ${pedidoFormatado.numeroOS} - Status: andamento`,
            text: emailText,
          });
        }
        await criarNotificacao({
          tipo: 'pedido',
          titulo: `Pedido ${pedidoFormatado.numeroOS} em andamento`,
          mensagem: `${pedidoFormatado.empresa} — colaborador iniciou a produção.`,
          rota: '/',
        });
      } catch (emailError) {
        console.error('Erro ao enviar e-mail de início de produção:', emailError.message);
      }
    }

    res.status(201).json({
      id: execucao.id,
      status: 'em_andamento',
      tempoAcumuladoBase: 0,
      referenciaInicio: agora,
      idMesclada: execucaoMesclada?.id ?? null,
    });
  } catch (error) {
    console.error('Erro ao iniciar etapa:', error.message);
    res.status(500).json({ message: 'Erro ao iniciar etapa', error: error.message });
  }
});

app.put('/execucoes-etapa/:id/pausar', async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const exec = await db.get('SELECT * FROM execucoes_etapa WHERE id = $1', [id]);
    if (!exec) return res.status(404).json({ message: 'Execução não encontrada.' });
    if (exec.status !== 'em_andamento') {
      return res.status(400).json({ message: 'Essa etapa não está em andamento.' });
    }
    const agora = formatDateToLocalISO(new Date(), 'pausar-etapa');
    const novoTempo = (Number(exec.tempoacumulado) || 0) + calcularTempoSegundos(exec.datapausada || exec.inicio, agora);
    await db.run("UPDATE execucoes_etapa SET status = 'pausado', tempoAcumulado = $1, dataPausada = $2, inicioUltimoTrecho = $3 WHERE id = $4", [novoTempo, agora, exec.datapausada || exec.inicio, id]);

    // Etapa mesclada usa o mesmo cronômetro — pausa junto.
    if (exec.grupoexecucaoid) {
      const irmas = await db.all(
        "SELECT * FROM execucoes_etapa WHERE grupoExecucaoId = $1 AND id != $2 AND status = 'em_andamento'",
        [exec.grupoexecucaoid, id]
      );
      for (const irma of irmas) {
        const tempoIrma = (Number(irma.tempoacumulado) || 0) + calcularTempoSegundos(irma.datapausada || irma.inicio, agora);
        await db.run("UPDATE execucoes_etapa SET status = 'pausado', tempoAcumulado = $1, dataPausada = $2, inicioUltimoTrecho = $3 WHERE id = $4", [tempoIrma, agora, irma.datapausada || irma.inicio, irma.id]);
        await fecharTrechos([irma.id], agora);
      }
    }
    await fecharTrechos([id], agora);

    res.json({ id, status: 'pausado', tempoAcumulado: Math.round(novoTempo) });
  } catch (error) {
    console.error('Erro ao pausar etapa:', error.message);
    res.status(500).json({ message: 'Erro ao pausar etapa', error: error.message });
  }
});

// Corrige o horário de pausa de uma etapa, sem mexer no início:
// - em andamento (colaborador esqueceu de pausar): pausa como se tivesse sido pausada em "fim",
//   somando só o trecho desde o último início/retomada até esse horário;
// - já pausada: troca o horário da última pausa por "fim", ajustando o tempo acumulado pela
//   diferença entre o horário novo e o antigo.
app.put('/execucoes-etapa/:id/pausar-retroativo', async (req, res) => {
  const id = parseInt(req.params.id);
  // Aceita o valor de um <input type="datetime-local"> ("YYYY-MM-DDTHH:mm[:ss]") e grava no
  // mesmo formato das demais datas (horário de São Paulo, "YYYY-MM-DD HH:mm:ss"). Não passa
  // por new Date() pra não converter o fuso do servidor.
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?$/.exec(String(req.body?.fim || ''));
  if (!match) {
    return res.status(400).json({ message: 'Informe o horário da pausa (fim) no formato AAAA-MM-DDTHH:mm.' });
  }
  const fim = `${match[1]} ${match[2]}${match[3] || ':00'}`;

  // Em andamento: fecha o trecho aberto no horário informado. Já pausada: move o fim do
  // último trecho fechado pro horário novo.
  const ajustarFimTrecho = async (ex, novoFim) => {
    if (ex.status === 'em_andamento') return fecharTrechos([ex.id], novoFim);
    try {
      await db.run(
        `UPDATE execucoes_trechos SET fim = $2
         WHERE id = (SELECT id FROM execucoes_trechos WHERE execucao_id = $1 AND fim IS NOT NULL ORDER BY id DESC LIMIT 1)`,
        [ex.id, novoFim]
      );
    } catch (error) {
      console.error('Erro ao ajustar fim de trecho de execução:', error.message);
    }
  };

  // Início do trecho que a pausa encerra e o novo tempo acumulado, pra uma execução do grupo.
  const calcularPausa = (ex) => {
    if (ex.status === 'em_andamento') {
      const inicioTrecho = ex.datapausada || ex.inicio;
      return { inicioTrecho, tempo: (Number(ex.tempoacumulado) || 0) + calcularTempoSegundos(inicioTrecho, fim) };
    }
    // Pausa antiga (sem inicioUltimoTrecho): o limite conhecido é o início da execução.
    const inicioTrecho = ex.inicioultimotrecho || ex.inicio;
    const diferenca = (new Date(fim) - new Date(ex.datapausada)) / 1000;
    return { inicioTrecho, tempo: Math.max(0, (Number(ex.tempoacumulado) || 0) + diferenca) };
  };

  try {
    const exec = await db.get('SELECT * FROM execucoes_etapa WHERE id = $1', [id]);
    if (!exec) return res.status(404).json({ message: 'Execução não encontrada.' });
    if (exec.status !== 'em_andamento' && exec.status !== 'pausado') {
      return res.status(400).json({ message: 'Essa etapa não está em andamento nem pausada.' });
    }
    const { inicioTrecho, tempo: novoTempo } = calcularPausa(exec);
    const agora = formatDateToLocalISO(new Date(), 'pausar-retroativo');
    if (new Date(fim) < new Date(inicioTrecho)) {
      return res.status(400).json({ message: `O horário da pausa não pode ser antes do início/retomada (${inicioTrecho}).` });
    }
    if (new Date(fim) > new Date(agora)) {
      return res.status(400).json({ message: 'O horário da pausa não pode ser no futuro.' });
    }
    await db.run(
      "UPDATE execucoes_etapa SET status = 'pausado', tempoAcumulado = $1, dataPausada = $2, inicioUltimoTrecho = $3 WHERE id = $4",
      [novoTempo, fim, inicioTrecho, id]
    );
    await ajustarFimTrecho(exec, fim);

    // Etapa mesclada usa o mesmo cronômetro — a pausa vale pro grupo inteiro, no mesmo horário.
    if (exec.grupoexecucaoid) {
      const irmas = await db.all(
        'SELECT * FROM execucoes_etapa WHERE grupoExecucaoId = $1 AND id != $2 AND status = $3',
        [exec.grupoexecucaoid, id, exec.status]
      );
      for (const irma of irmas) {
        const pausaIrma = calcularPausa(irma);
        await db.run(
          "UPDATE execucoes_etapa SET status = 'pausado', tempoAcumulado = $1, dataPausada = $2, inicioUltimoTrecho = $3 WHERE id = $4",
          [pausaIrma.tempo, fim, pausaIrma.inicioTrecho, irma.id]
        );
        await ajustarFimTrecho(irma, fim);
      }
    }

    res.json({ id, status: 'pausado', tempoAcumulado: Math.round(novoTempo), dataPausada: fim });
  } catch (error) {
    console.error('Erro ao ajustar pausa da etapa:', error.message);
    res.status(500).json({ message: 'Erro ao ajustar pausa da etapa', error: error.message });
  }
});

app.put('/execucoes-etapa/:id/retomar', async (req, res) => {
  const id = parseInt(req.params.id);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const execResult = await client.query('SELECT * FROM execucoes_etapa WHERE id = $1', [id]);
    const exec = execResult.rows[0];
    if (!exec) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Execução não encontrada.' });
    }
    if (exec.status !== 'pausado') {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'Essa etapa não está pausada.' });
    }
    // Mesma trava do /iniciar: serializa retomadas concorrentes do mesmo colaborador pra não
    // criar duas execuções em_andamento ao mesmo tempo (ex: retomar duas etapas pausadas quase
    // junto).
    await client.query('SELECT pg_advisory_xact_lock($1)', [Number(exec.colaborador_id)]);
    const emAndamentoResult = await client.query(
      "SELECT id FROM execucoes_etapa WHERE colaborador_id = $1 AND status = 'em_andamento'",
      [exec.colaborador_id]
    );
    if (emAndamentoResult.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: 'Você já está executando outra etapa. Pause ou conclua antes de retomar essa.' });
    }
    const agora = formatDateToLocalISO(new Date(), 'retomar-etapa');
    await client.query("UPDATE execucoes_etapa SET status = 'em_andamento', dataPausada = $1 WHERE id = $2", [agora, id]);

    // Etapa mesclada retoma junto, no mesmo instante.
    let idsRetomadas = [id];
    if (exec.grupoexecucaoid) {
      const irmasResult = await client.query(
        "UPDATE execucoes_etapa SET status = 'em_andamento', dataPausada = $1 WHERE grupoExecucaoId = $2 AND id != $3 AND status = 'pausado' RETURNING id",
        [agora, exec.grupoexecucaoid, id]
      );
      idsRetomadas = idsRetomadas.concat(irmasResult.rows.map((r) => r.id));
    }

    await client.query('COMMIT');
    await abrirTrechos(idsRetomadas, agora);
    res.json({ id, status: 'em_andamento', tempoAcumuladoBase: Math.round(Number(exec.tempoacumulado) || 0), referenciaInicio: agora });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Erro ao retomar etapa:', error.message);
    res.status(500).json({ message: 'Erro ao retomar etapa', error: error.message });
  } finally {
    client.release();
  }
});

app.put('/execucoes-etapa/:id/concluir', async (req, res) => {
  const id = parseInt(req.params.id);
  const quantidadeProduzida = parseInt(req.body?.quantidadeProduzida);
  if (!Number.isInteger(quantidadeProduzida) || quantidadeProduzida < 0) {
    return res.status(400).json({ message: 'Informe quantas peças foram feitas (quantidadeProduzida deve ser um inteiro maior ou igual a zero).' });
  }
  try {
    const exec = await db.get('SELECT * FROM execucoes_etapa WHERE id = $1', [id]);
    if (!exec) return res.status(404).json({ message: 'Execução não encontrada.' });
    if (exec.status === 'concluido') {
      return res.status(400).json({ message: 'Essa etapa já foi concluída.' });
    }

    // Etapa mesclada fecha junto, com a mesma quantidade (cronômetro único = mesma peça
    // avançando as duas etapas ao mesmo tempo). Cada uma mantém sua própria contagem de
    // quantidade produzida/restante, então processa cada execução do grupo separadamente.
    const irmas = exec.grupoexecucaoid
      ? await db.all(
          "SELECT * FROM execucoes_etapa WHERE grupoExecucaoId = $1 AND id != $2 AND status != 'concluido'",
          [exec.grupoexecucaoid, id]
        )
      : [];
    const agora = formatDateToLocalISO(new Date(), 'concluir-etapa');

    const fecharExecucao = async (execAtual) => {
      const itemInfo = await db.get(
        `SELECT ip.id, ip.codigoDesenho, ip.quantidadePedido, p.empresa, p.numeroOS
         FROM itens_pedidos ip JOIN pedidos p ON p.id = ip.pedido_id
         WHERE ip.id = $1`,
        [execAtual.item_pedido_id]
      );
      const jaProduzidas = await db.get(
        `SELECT COALESCE(SUM(quantidadeProduzida), 0) AS total FROM execucoes_etapa
         WHERE item_pedido_id = $1 AND etapa_chicote_id = $2 AND status = 'concluido' AND id != $3`,
        [execAtual.item_pedido_id, execAtual.etapa_chicote_id, execAtual.id]
      );
      const qtdPedido = Number(itemInfo?.quantidadepedido) || 0;
      const somaJaProduzida = Number(jaProduzidas.total) || 0;
      // Não bloqueia por quantidade: várias pessoas costumam trabalhar na mesma etapa ao
      // mesmo tempo, e quem chega depois (com a etapa já batendo o total por causa de outra
      // execução concluída nesse meio-tempo) ainda precisa conseguir concluir a própria
      // execução — só não conta mais nada acima do total pra "quantidadeRestante" no relatório.
      const restanteAntes = qtdPedido > 0 ? Math.max(0, qtdPedido - somaJaProduzida) : null;

      let tempoFinal = Number(execAtual.tempoacumulado) || 0;
      if (execAtual.status === 'em_andamento') {
        tempoFinal += calcularTempoSegundos(execAtual.datapausada || execAtual.inicio, agora);
      }
      await db.run(
        "UPDATE execucoes_etapa SET status = 'concluido', tempoAcumulado = $1, dataConclusao = $2, quantidadeProduzida = $3 WHERE id = $4",
        [tempoFinal, agora, quantidadeProduzida, execAtual.id]
      );
      if (execAtual.status === 'em_andamento') await fecharTrechos([execAtual.id], agora);

      const restante = restanteAntes != null ? Math.max(0, restanteAntes - quantidadeProduzida) : null;
      const etapaCompleta = restanteAntes == null || restanteAntes - quantidadeProduzida <= 0;
      return { tempoFinal, restante, etapaCompleta, itemInfo };
    };

    const principal = await fecharExecucao(exec);
    const secundarias = [];
    for (const irma of irmas) {
      secundarias.push({ exec: irma, resultado: await fecharExecucao(irma) });
    }

    const nomesEtapas = await Promise.all(
      [exec, ...irmas].map((e) => db.get('SELECT nome FROM etapas_chicote WHERE id = $1', [e.etapa_chicote_id]))
    );
    const colaborador = await db.get('SELECT nome FROM colaboradores WHERE id = $1', [exec.colaborador_id]);
    const nomeEtapaTitulo = nomesEtapas.map((e) => e?.nome || 'etapa').join(' + ');
    await criarNotificacao({
      tipo: 'etapa_concluida',
      titulo: `${colaborador?.nome || 'Colaborador'} concluiu "${nomeEtapaTitulo}"${principal.etapaCompleta ? '' : ' (parcial)'}`,
      mensagem: principal.itemInfo
        ? `${principal.itemInfo.empresa} — ${empresaConfig.sigla()} ${principal.itemInfo.numeroos} · ${principal.itemInfo.codigodesenho} — ${quantidadeProduzida} peça(s) feita(s)${principal.etapaCompleta ? '' : `, restam ${principal.restante}`}.`
        : `${quantidadeProduzida} peça(s) feita(s).`,
      rota: '/',
    });

    await recalcularMediaSeItemCompleto(exec.item_pedido_id);

    res.json({
      id,
      status: 'concluido',
      tempoAcumulado: Math.round(principal.tempoFinal),
      quantidadeProduzida,
      restante: principal.restante,
      etapaCompleta: principal.etapaCompleta,
      mescladas: secundarias.map((s) => ({
        id: s.exec.id,
        etapaChicoteId: s.exec.etapa_chicote_id,
        tempoAcumulado: Math.round(s.resultado.tempoFinal),
        restante: s.resultado.restante,
        etapaCompleta: s.resultado.etapaCompleta,
      })),
    });
  } catch (error) {
    console.error('Erro ao concluir etapa:', error.message);
    res.status(500).json({ message: 'Erro ao concluir etapa', error: error.message });
  }
});

// Conclui direto uma etapa que nunca foi iniciada por ninguém — usado pelo admin pra fechar
// etapas "puladas"/esquecidas sem precisar simular um início. Tempo fica zerado (nunca foi
// cronometrado de verdade) e a execução é atribuída ao colaborador escolhido no momento.
app.post('/execucoes-etapa/concluir-direto', async (req, res) => {
  const { itemPedidoId, etapaChicoteId, colaboradorId } = req.body;
  const quantidadeProduzida = parseInt(req.body?.quantidadeProduzida);
  if (!itemPedidoId || !etapaChicoteId || !colaboradorId) {
    return res.status(400).json({ message: 'itemPedidoId, etapaChicoteId e colaboradorId são obrigatórios.' });
  }
  if (!Number.isInteger(quantidadeProduzida) || quantidadeProduzida < 0) {
    return res.status(400).json({ message: 'Informe quantas peças foram feitas (quantidadeProduzida deve ser um inteiro maior ou igual a zero).' });
  }
  try {
    const itemInfo = await db.get(
      `SELECT ip.id, ip.codigoDesenho, ip.quantidadePedido, ip.pedido_id, p.empresa, p.numeroOS
       FROM itens_pedidos ip JOIN pedidos p ON p.id = ip.pedido_id
       WHERE ip.id = $1`,
      [itemPedidoId]
    );
    if (!itemInfo) return res.status(404).json({ message: 'Item do pedido não encontrado.' });

    const jaProduzidas = await db.get(
      `SELECT COALESCE(SUM(quantidadeProduzida), 0) AS total FROM execucoes_etapa
       WHERE item_pedido_id = $1 AND etapa_chicote_id = $2 AND status = 'concluido'`,
      [itemPedidoId, etapaChicoteId]
    );
    const qtdPedido = Number(itemInfo.quantidadepedido) || 0;
    const somaJaProduzida = Number(jaProduzidas.total) || 0;
    const restanteAntes = qtdPedido > 0 ? Math.max(0, qtdPedido - somaJaProduzida) : null;

    const agora = formatDateToLocalISO(new Date(), 'concluir-etapa-direto');
    const execucao = await db.get(
      `INSERT INTO execucoes_etapa (item_pedido_id, etapa_chicote_id, colaborador_id, status, inicio, tempoAcumulado, dataConclusao, quantidadeProduzida)
       VALUES ($1, $2, $3, 'concluido', $4, 0, $4, $5) RETURNING id`,
      [itemPedidoId, etapaChicoteId, colaboradorId, agora, quantidadeProduzida]
    );

    // Etapa concluída direto (nunca passou por /iniciar) também precisa levar o pedido pra
    // "andamento" — senão ele fica preso em "novo" mesmo com produção já concluída nele.
    await db.run("UPDATE pedidos SET status = 'andamento', inicio = $2 WHERE id = $1 AND status = 'novo'", [itemInfo.pedido_id, agora]);

    const restante = restanteAntes != null ? Math.max(0, restanteAntes - quantidadeProduzida) : null;
    const etapaCompleta = restanteAntes == null || restanteAntes - quantidadeProduzida <= 0;
    const [colaborador, etapa] = await Promise.all([
      db.get('SELECT nome FROM colaboradores WHERE id = $1', [colaboradorId]),
      db.get('SELECT nome FROM etapas_chicote WHERE id = $1', [etapaChicoteId]),
    ]);
    await criarNotificacao({
      tipo: 'etapa_concluida',
      titulo: `"${etapa?.nome || 'Etapa'}" concluída pelo admin em nome de ${colaborador?.nome || 'colaborador'}${etapaCompleta ? '' : ' (parcial)'}`,
      mensagem: `${itemInfo.empresa} — ${empresaConfig.sigla()} ${itemInfo.numeroos} · ${itemInfo.codigodesenho} — ${quantidadeProduzida} peça(s) feita(s)${etapaCompleta ? '' : `, restam ${restante}`}.`,
      rota: '/',
    });

    await recalcularMediaSeItemCompleto(itemPedidoId);

    res.status(201).json({ id: execucao.id, status: 'concluido', quantidadeProduzida, restante, etapaCompleta });
  } catch (error) {
    console.error('Erro ao concluir etapa direto:', error.message);
    res.status(500).json({ message: 'Erro ao concluir etapa direto', error: error.message });
  }
});

app.put('/execucoes-etapa/:id/zerar', async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const exec = await db.get('SELECT * FROM execucoes_etapa WHERE id = $1', [id]);
    if (!exec) return res.status(404).json({ message: 'Execução não encontrada.' });
    // Zera o grupo inteiro junto — não faz sentido apagar só metade de uma etapa mesclada.
    if (exec.grupoexecucaoid) {
      await db.run('DELETE FROM execucoes_etapa WHERE grupoExecucaoId = $1', [exec.grupoexecucaoid]);
    } else {
      await db.run('DELETE FROM execucoes_etapa WHERE id = $1', [id]);
    }
    res.json({ id, removida: true });
  } catch (error) {
    console.error('Erro ao zerar tempo da execução:', error.message);
    res.status(500).json({ message: 'Erro ao zerar tempo da execução', error: error.message });
  }
});

// Corrige uma conclusão feita por engano: volta a etapa pra "em andamento" mantendo o
// tempo já acumulado (o cronômetro continua de onde parou, não do zero) e limpa a
// quantidade produzida registrada, já que ela também fazia parte do engano.
app.put('/execucoes-etapa/:id/reabrir', async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const exec = await db.get('SELECT * FROM execucoes_etapa WHERE id = $1', [id]);
    if (!exec) return res.status(404).json({ message: 'Execução não encontrada.' });
    if (exec.status !== 'concluido') {
      return res.status(400).json({ message: 'Só é possível retomar uma etapa que está concluída.' });
    }
    const emAndamento = await db.get(
      "SELECT id FROM execucoes_etapa WHERE colaborador_id = $1 AND status = 'em_andamento'",
      [exec.colaborador_id]
    );
    if (emAndamento) {
      return res.status(409).json({ message: 'Esse colaborador já está com outra etapa em andamento no momento. Peça pra ele pausar ou concluir antes de retomar essa.' });
    }
    const agora = formatDateToLocalISO(new Date(), 'reabrir-etapa');
    await db.run(
      "UPDATE execucoes_etapa SET status = 'em_andamento', dataPausada = $1, dataConclusao = NULL, quantidadeProduzida = NULL WHERE id = $2",
      [agora, id]
    );

    // Reabre a etapa mesclada junto, senão o grupo fica com uma perna concluída e outra não.
    let idsReabertas = [id];
    if (exec.grupoexecucaoid) {
      const irmas = await db.all(
        "UPDATE execucoes_etapa SET status = 'em_andamento', dataPausada = $1, dataConclusao = NULL, quantidadeProduzida = NULL WHERE grupoExecucaoId = $2 AND id != $3 AND status = 'concluido' RETURNING id",
        [agora, exec.grupoexecucaoid, id]
      );
      idsReabertas = idsReabertas.concat(irmas.map((r) => r.id));
    }
    await abrirTrechos(idsReabertas, agora);

    // Reabrir uma etapa é retomar produção — o pedido não pode ficar preso em "novo"/"concluido"
    // com uma etapa rodando de novo (foi exatamente isso que aconteceu na OS 937: reabriu a
    // etapa mas o pedido continuou "novo" porque só /iniciar e /concluir-direto moviam pra
    // "andamento").
    await db.run(
      `UPDATE pedidos SET status = 'andamento'
       WHERE id = (SELECT pedido_id FROM itens_pedidos WHERE id = $1) AND status != 'andamento'`,
      [exec.item_pedido_id]
    );

    res.json({ id, status: 'em_andamento', tempoAcumuladoBase: Math.round(Number(exec.tempoacumulado) || 0), referenciaInicio: agora });
  } catch (error) {
    console.error('Erro ao retomar etapa concluída:', error.message);
    res.status(500).json({ message: 'Erro ao retomar etapa concluída', error: error.message });
  }
});

// Corrige a quantidade produzida registrada numa execução já concluída — sem apagar o tempo
// acumulado nem o registro em si (diferente de "zerar", que apaga tudo). Usado quando um
// colaborador concluiu a etapa com a quantidade errada (etapa não estava de fato pronta): a
// soma de quantidadeProduzida das execuções concluídas é o que trava /iniciar pra outro
// colaborador, então corrigir aqui pra baixo libera a etapa sem jogar fora o tempo que já foi
// gasto de verdade (ele continua contando nos relatórios de tempo do colaborador).
app.put('/execucoes-etapa/:id/corrigir-quantidade', async (req, res) => {
  const id = parseInt(req.params.id);
  const quantidadeProduzida = parseInt(req.body?.quantidadeProduzida);
  if (!Number.isInteger(quantidadeProduzida) || quantidadeProduzida < 0) {
    return res.status(400).json({ message: 'Informe a quantidade correta (inteiro maior ou igual a zero).' });
  }
  try {
    const exec = await db.get('SELECT * FROM execucoes_etapa WHERE id = $1', [id]);
    if (!exec) return res.status(404).json({ message: 'Execução não encontrada.' });
    if (exec.status !== 'concluido') {
      return res.status(400).json({ message: 'Só é possível corrigir a quantidade de uma execução concluída.' });
    }
    await db.run('UPDATE execucoes_etapa SET quantidadeProduzida = $1 WHERE id = $2', [quantidadeProduzida, id]);
    await recalcularMediaSeItemCompleto(exec.item_pedido_id);
    res.json({ id, quantidadeProduzida });
  } catch (error) {
    console.error('Erro ao corrigir quantidade produzida:', error.message);
    res.status(500).json({ message: 'Erro ao corrigir quantidade produzida', error: error.message });
  }
});

app.get('/execucoes-etapa/ativas', async (req, res) => {
  try {
    const rows = await db.all(`
      SELECT ex.id, ex.tempoAcumulado, ex.inicio, ex.dataPausada,
             p.id AS pedidoId, p.empresa, p.numeroOS,
             ip.codigoDesenho, ip.chicote_id,
             ec.nome AS etapaNome, ec.ordem AS etapaOrdem,
             col.nome AS colaboradorNome
      FROM execucoes_etapa ex
      JOIN itens_pedidos ip ON ip.id = ex.item_pedido_id
      JOIN pedidos p ON p.id = ip.pedido_id
      JOIN etapas_chicote ec ON ec.id = ex.etapa_chicote_id
      JOIN colaboradores col ON col.id = ex.colaborador_id
      WHERE ex.status = 'em_andamento'
      ORDER BY ex.inicio ASC
    `);
    const resultado = rows.map((r) => ({
      id: r.id,
      pedidoId: r.pedidoid,
      empresa: r.empresa,
      numeroOS: r.numeroos,
      codigoDesenho: r.codigodesenho,
      chicoteId: r.chicote_id,
      etapaNome: r.etapanome,
      etapaOrdem: r.etapaordem,
      colaboradorNome: r.colaboradornome,
      tempoAcumuladoBase: Math.round(Number(r.tempoacumulado) || 0),
      referenciaInicio: r.datapausada || r.inicio,
    }));
    res.json(resultado);
  } catch (error) {
    console.error('Erro ao listar execuções ativas:', error.message);
    res.status(500).json({ message: 'Erro ao listar execuções ativas', error: error.message });
  }
});

// Lista TODAS as execuções em andamento/pausadas do sistema, com LEFT JOIN em tudo — ao
// contrário de /execucoes-etapa/ativas (que usa JOIN normal e some com a linha se a etapa, o
// item ou o pedido não existir mais), essa rota é feita pra achar execuções órfãs: quando o
// vínculo de chicote de um item é corrigido/trocado e a etapa antiga é apagada, a execução que
// estava em andamento nela fica "presa" — trava o colaborador de iniciar qualquer coisa nova e
// não aparece em nenhuma árvore normal (OS > item > etapa) pra alguém cancelar. Aqui ela some
// como "etapa removida"/"pedido não encontrado" em vez de simplesmente desaparecer.
app.get('/execucoes-etapa/abertas', async (req, res) => {
  try {
    const rows = await db.all(`
      SELECT ex.id, ex.status, ex.tempoAcumulado, ex.inicio, ex.dataPausada, ex.inicioUltimoTrecho,
             p.id AS pedidoId, p.empresa, p.numeroOS,
             ip.codigoDesenho,
             ec.nome AS etapaNome, ec.ordem AS etapaOrdem,
             col.id AS colaboradorId, col.nome AS colaboradorNome
      FROM execucoes_etapa ex
      LEFT JOIN itens_pedidos ip ON ip.id = ex.item_pedido_id
      LEFT JOIN pedidos p ON p.id = ip.pedido_id
      LEFT JOIN etapas_chicote ec ON ec.id = ex.etapa_chicote_id
      LEFT JOIN colaboradores col ON col.id = ex.colaborador_id
      WHERE ex.status IN ('em_andamento', 'pausado')
      ORDER BY ex.status = 'em_andamento' DESC, ex.inicio ASC
    `);
    const resultado = rows.map((r) => ({
      id: r.id,
      status: r.status,
      colaboradorId: r.colaboradorid,
      colaboradorNome: r.colaboradornome || '(colaborador removido)',
      empresa: r.empresa || null,
      numeroOS: r.numeroos || null,
      codigoDesenho: r.codigodesenho || null,
      etapaNome: r.etapanome || null,
      etapaOrdem: r.etapaordem ?? null,
      orfao: !r.etapanome || !r.empresa,
      tempoAcumuladoBase: Math.round(Number(r.tempoacumulado) || 0),
      referenciaInicio: r.datapausada || r.inicio,
      // Só pra pausadas: horário da pausa e início do trecho que ela encerrou (limite pra corrigir).
      dataPausada: r.status === 'pausado' ? r.datapausada : null,
      inicioUltimoTrecho: r.status === 'pausado' ? (r.inicioultimotrecho || r.inicio) : null,
    }));
    res.json(resultado);
  } catch (error) {
    console.error('Erro ao listar execuções abertas:', error.message);
    res.status(500).json({ message: 'Erro ao listar execuções abertas', error: error.message });
  }
});

app.get('/ordens-producao/monitor', async (req, res) => {
  try {
    const pedidos = await db.all(`
      SELECT id, empresa, numeroOS, status, ordemPrioridade
      FROM pedidos
      WHERE prioritario = 1 AND status IN ('novo', 'andamento')
      ORDER BY ordemPrioridade ASC NULLS LAST, empresa, numeroOS
    `);

    if (pedidos.length === 0) {
      return res.json([]);
    }

    const pedidoIds = pedidos.map((p) => p.id);
    const itens = await db.all(
      'SELECT id, pedido_id, codigoDesenho, quantidadePedido, chicote_id FROM itens_pedidos WHERE pedido_id = ANY($1::int[]) AND chicote_id IS NOT NULL',
      [pedidoIds]
    );

    if (itens.length === 0) {
      return res.json(pedidos.map((p) => ({
        id: p.id,
        empresa: p.empresa,
        numeroOS: p.numeroos,
        status: p.status,
        ordemPrioridade: p.ordemprioridade,
        itens: [],
      })));
    }

    const chicoteIds = [...new Set(itens.map((i) => i.chicote_id))];
    const itemIds = itens.map((i) => i.id);

    const chicotes = await db.all(
      'SELECT id, tempoIdeal FROM chicotes WHERE id = ANY($1::int[])',
      [chicoteIds]
    );
    const chicoteTempoIdealMap = new Map(chicotes.map((c) => [c.id, c.tempoideal]));

    const etapas = await db.all(
      'SELECT id, chicote_id, ordem, nome, setor, quemTexto, colaboradores, instrucoes, tempoIdeal FROM etapas_chicote WHERE chicote_id = ANY($1::int[]) ORDER BY ordem',
      [chicoteIds]
    );
    const execucoes = await db.all(
      `SELECT ex.*, col.nome AS colaboradorNome FROM execucoes_etapa ex
       JOIN colaboradores col ON col.id = ex.colaborador_id
       WHERE ex.item_pedido_id = ANY($1::int[])`,
      [itemIds]
    );

    const calcularExecucao = (exec) => {
      if (!exec) return null;
      const base = Math.round(Number(exec.tempoacumulado) || 0);
      if (exec.status === 'em_andamento') {
        return {
          id: exec.id,
          status: exec.status,
          colaboradorNome: exec.colaboradornome,
          tempoAcumuladoBase: base,
          referenciaInicio: exec.datapausada || exec.inicio,
        };
      }
      return { id: exec.id, status: exec.status, colaboradorNome: exec.colaboradornome, tempoAcumulado: base, quantidadeProduzida: Number(exec.quantidadeproduzida) || 0 };
    };

    const resultado = pedidos.map((pedido) => ({
      id: pedido.id,
      empresa: pedido.empresa,
      numeroOS: pedido.numeroos,
      status: pedido.status,
      ordemPrioridade: pedido.ordemprioridade,
      itens: itens
        .filter((item) => item.pedido_id === pedido.id)
        .map((item) => {
          const qtd = Number(item.quantidadepedido) || 0;
          const etapasDoItem = etapas
            .filter((e) => e.chicote_id === item.chicote_id)
            .map((e) => {
              const execucoesDaEtapa = execucoes
                .filter((ex) => ex.item_pedido_id === item.id && ex.etapa_chicote_id === e.id)
                .sort((a, b) => b.id - a.id);
              const execucaoMaisRecente = execucoesDaEtapa[0];
              const concluidas = execucoesDaEtapa.filter((ex) => ex.status === 'concluido');
              const quantidadeProduzidaBruta = concluidas.reduce((soma, ex) => soma + (Number(ex.quantidadeproduzida) || 0), 0);
              // Ver comentário equivalente no /ordens-producao: total nunca passa da quantidade
              // pedida, mesmo que dois colaboradores tenham registrado a quantidade cheia cada um.
              const quantidadeProduzida = qtd > 0 ? Math.min(quantidadeProduzidaBruta, qtd) : quantidadeProduzidaBruta;
              const quantidadeRestante = qtd > 0 ? Math.max(0, qtd - quantidadeProduzida) : null;
              const concluida = qtd > 0 ? quantidadeProduzida >= qtd : concluidas.length > 0;
              // Tempo da etapa = média entre os colaboradores que a concluíram.
              const tempoMedioConcluido = concluidas.length > 0
                ? concluidas.reduce((soma, ex) => soma + (Number(ex.tempoacumulado) || 0), 0) / concluidas.length
                : null;
              // Todas as execuções da etapa (qualquer colaborador, qualquer status), pra mostrar
              // todo mundo que trabalhou/está trabalhando na mesma etapa, não só a mais recente.
              const execucoesEtapa = execucoesDaEtapa.map((ex) => calcularExecucao(ex));
              return {
                id: e.id,
                ordem: e.ordem,
                nome: e.nome,
                setor: e.setor,
                quemTexto: e.quemtexto,
                colaboradores: e.colaboradores,
                instrucoes: e.instrucoes,
                tempoIdeal: e.tempoideal,
                execucao: calcularExecucao(execucaoMaisRecente),
                execucoes: execucoesEtapa,
                concluida,
                quantidadeProduzida,
                quantidadeRestante,
                tempoMedioConcluido,
              };
            });
          const todasConcluidas = etapasDoItem.length > 0 && etapasDoItem.every((e) => e.concluida);
          const tempoTotalReal = todasConcluidas && qtd > 0
            ? Math.round(etapasDoItem.reduce((soma, e) => soma + e.tempoMedioConcluido, 0) / qtd)
            : null;
          etapasDoItem.forEach((e) => delete e.tempoMedioConcluido);
          return {
            id: item.id,
            codigoDesenho: item.codigodesenho,
            quantidadePedido: item.quantidadepedido,
            chicoteId: item.chicote_id,
            tempoIdeal: chicoteTempoIdealMap.get(item.chicote_id) ?? null,
            tempoTotalReal,
            etapas: etapasDoItem,
          };
        }),
    }));

    res.json(resultado);
  } catch (error) {
    console.error('Erro ao listar monitor de produção:', error.message);
    res.status(500).json({ message: 'Erro ao listar monitor de produção', error: error.message });
  }
});

app.get('/historico-entregas/:pedidoId', async (req, res) => {
  const pedidoId = parseInt(req.params.pedidoId);
  try {
    const historico = await db.all(`
      SELECT h.*, i.codigoDesenho 
      FROM historico_entregas h 
      LEFT JOIN itens_pedidos i ON h.item_id = i.id 
      WHERE h.pedido_id = $1
      ORDER BY h.dataEdicao ASC
    `, [pedidoId]);
    console.log(`GET /historico-entregas/${pedidoId} - Dados retornados:`, historico);
    res.json(historico);
  } catch (error) {
    console.error(`Erro ao buscar histórico para pedido ${pedidoId}:`, error.message);
    res.status(500).json({ message: 'Erro ao buscar histórico', error: error.message });
  }
});

app.put('/historico-entregas/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const { quantidadeEntregue } = req.body;

  if (quantidadeEntregue === undefined || quantidadeEntregue < 0) {
    return res.status(400).json({ message: 'Quantidade entregue deve ser um número não negativo' });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const historicoResult = await client.query('SELECT * FROM historico_entregas WHERE id = $1', [id]);
    if (historicoResult.rows.length === 0) {
      throw new Error('Entrada de entrega não encontrada');
    }
    const historicoEntry = historicoResult.rows[0];
    const itemId = historicoEntry.item_id;
    const pedidoId = historicoEntry.pedido_id;

    const dataEdicao = formatDateToLocalISO(new Date(), 'edit_historico_entrega');
    const updateResult = await client.query(
      'UPDATE historico_entregas SET quantidadeEntregue = $1, dataEdicao = $2 WHERE id = $3 RETURNING *',
      [quantidadeEntregue, dataEdicao, id]
    );
    const updatedEntry = updateResult.rows[0];

    const historicoTotalResult = await client.query(
      'SELECT SUM(quantidadeEntregue) as total FROM historico_entregas WHERE item_id = $1',
      [itemId]
    );
    const totalEntregue = parseInt(historicoTotalResult.rows[0].total, 10) || 0;

    await client.query(
      'UPDATE itens_pedidos SET quantidadeEntregue = $1 WHERE id = $2',
      [totalEntregue, itemId]
    );

    const itemResult = await client.query('SELECT codigoDesenho FROM itens_pedidos WHERE id = $1', [itemId]);
    const codigoDesenho = itemResult.rows[0]?.codigodesenho || 'Desconhecido';

    await client.query('COMMIT');

    const responseData = {
      ...updatedEntry,
      codigoDesenho
    };
    console.log(`PUT /historico-entregas/${id} - Dados retornados ao frontend:`, responseData);
    res.status(200).json(responseData);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Erro ao editar entrada de entrega:', error.message);
    res.status(500).json({ message: 'Erro ao editar entrada de entrega', error: error.message });
  } finally {
    client.release();
  }
});

app.delete('/historico-entregas/:id', async (req, res) => {
  const id = parseInt(req.params.id);

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const historicoResult = await client.query('SELECT * FROM historico_entregas WHERE id = $1', [id]);
    if (historicoResult.rows.length === 0) {
      throw new Error('Entrada de entrega não encontrada');
    }
    const historicoEntry = historicoResult.rows[0];
    const itemId = historicoEntry.item_id;

    console.log(`DELETE /historico-entregas/${id} - Excluindo entrada do histórico:`, historicoEntry);

    const deleteResult = await client.query('DELETE FROM historico_entregas WHERE id = $1 RETURNING *', [id]);
    if (deleteResult.rowCount === 0) {
      throw new Error('Entrada de entrega não encontrada');
    }

    const historicoTotalResult = await client.query(
      'SELECT SUM(quantidadeEntregue) as total FROM historico_entregas WHERE item_id = $1',
      [itemId]
    );
    const totalEntregue = parseInt(historicoTotalResult.rows[0].total, 10) || 0;

    await client.query(
      'UPDATE itens_pedidos SET quantidadeEntregue = $1 WHERE id = $2',
      [totalEntregue, itemId]
    );

    await client.query('COMMIT');

    res.status(204).send();
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Erro ao excluir entrada de entrega:', error.message);
    res.status(500).json({ message: 'Erro ao excluir entrada de entrega', error: error.message });
  } finally {
    client.release();
  }
});

app.get('/historico-observacoes/:pedidoId', async (req, res) => {
  const pedidoId = parseInt(req.params.pedidoId);
  try {
    const historico = await db.all(`
      SELECT id, pedido_id, observacao, dataEdicao 
      FROM historico_observacoes 
      WHERE pedido_id = $1
      ORDER BY dataEdicao ASC
    `, [pedidoId]);
    const historicoFormatado = historico.map(entry => ({
      id: entry.id,
      pedido_id: entry.pedido_id,
      observacao: entry.observacao,
      dataEdicao: entry.dataedicao ? converterFormatoData(entry.dataedicao) : null
    }));
    res.json(historicoFormatado || []);
  } catch (error) {
    console.error(`Erro ao buscar histórico de observações para pedido ${pedidoId}:`, error.message);
    res.status(500).json({ message: 'Erro ao buscar histórico de observações', error: error.message });
  }
});

app.put('/historico-observacoes/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const { observacao } = req.body;

  if (!observacao || observacao.trim() === '') {
    return res.status(400).json({ message: 'Observação não pode ser vazia' });
  }

  try {
    const dataEdicao = formatDateToLocalISO(new Date(), 'edit_observacao');
    const result = await pool.query(
      'UPDATE historico_observacoes SET observacao = $1, dataEdicao = $2 WHERE id = $3 RETURNING *',
      [observacao.trim(), dataEdicao, id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Observação não encontrada' });
    }
    const updatedEntry = result.rows[0];
    res.status(200).json({
      id: updatedEntry.id,
      pedido_id: updatedEntry.pedido_id,
      observacao: updatedEntry.observacao,
      dataEdicao: updatedEntry.dataedicao ? converterFormatoData(updatedEntry.dataedicao) : null
    });
  } catch (error) {
    console.error('Erro ao editar observação:', error.message);
    res.status(500).json({ message: 'Erro ao editar observação', error: error.message });
  }
});

app.delete('/historico-observacoes/:id', async (req, res) => {
  const id = parseInt(req.params.id);

  try {
    const result = await pool.query('DELETE FROM historico_observacoes WHERE id = $1 RETURNING *', [id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Observação não encontrada' });
    }
    res.status(200).json({ message: 'Observação excluída com sucesso' });
  } catch (error) {
    console.error('Erro ao excluir observação:', error.message);
    res.status(500).json({ message: 'Erro ao excluir observação', error: error.message });
  }
});

app.put('/pedidos/:id', async (req, res) => {
  const id = parseInt(req.params.id);
  const { 
    empresa, 
    numeroOS,
    dataEntrada,
    previsaoEntrega,
    responsavel, 
    status, 
    inicio, 
    tempo, 
    peso, 
    volume, 
    dataConclusao, 
    pausado, 
    tempoPausado, 
    dataPausada,
    dataInicioPausa,
    itens,
    ocCliente
  } = req.body;

  const inicioFormatado = converterFormatoData(inicio);
  const dataConclusaoFormatada = status === 'concluido' && !dataConclusao
    ? new Date().toISOString().slice(0, 19).replace('T', ' ')
    : dataConclusao ? converterFormatoData(dataConclusao) : null;
  const dataPausadaFormatada = dataPausada ? converterFormatoData(dataPausada) : null;
  const dataInicioPausaFormatada = dataInicioPausa ? converterFormatoData(dataInicioPausa) : null;

  const tempoFinal = pausado === '1' ? Number(tempoPausado) : Number(tempo);
  const empresaResolvida = empresa ? await resolverNomeEmpresa(empresa) : empresa;
  // Execuções em andamento fechadas por concluir o pedido — trechos fechados depois do COMMIT.
  const trechosParaFechar = [];
  let dataFechamentoTrechos = null;

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // O formulário de edição manda o pedido inteiro, com o status que estava na tela. Se a tela
    // estava desatualizada, ele mandava "novo" e desfazia o "andamento" gravado ao iniciar uma
    // etapa (OS 1070). Pedido com produção registrada não volta pra "novo".
    let statusFinal = status;
    let inicioFinal = inicioFormatado;
    if (status === 'novo') {
      const atual = await client.query(
        `SELECT p.status, p.inicio,
                EXISTS (SELECT 1 FROM execucoes_etapa ex JOIN itens_pedidos ip ON ip.id = ex.item_pedido_id
                        WHERE ip.pedido_id = $1) AS tem_producao
         FROM pedidos p WHERE p.id = $1`,
        [id]
      );
      const linha = atual.rows[0];
      if (linha && linha.tem_producao && linha.status !== 'concluido') {
        statusFinal = 'andamento';
        inicioFinal = linha.inicio || inicioFormatado;
      }
    }

    const pedidoSql = `
      UPDATE pedidos SET
        empresa = $1,
        numeroOS = $2,
        dataEntrada = $3,
        previsaoEntrega = $4,
        responsavel = $5,
        status = $6,
        inicio = $7,
        tempo = $8,
        peso = $9,
        volume = $10,
        dataConclusao = $11,
        pausado = $12,
        tempoPausado = $13,
        dataPausada = $14,
        dataInicioPausa = $15,
        ocCliente = $16
      WHERE id = $17
      RETURNING *
    `;
    const pedidoValues = [
      empresaResolvida || null,
      numeroOS || null,
      dataEntrada || null,
      previsaoEntrega || null,
      responsavel || null,
      statusFinal,
      inicioFinal,
      tempoFinal,
      peso || null,
      volume || null,
      dataConclusaoFormatada,
      pausado || 0,
      Number(tempoPausado) || 0,
      dataPausadaFormatada,
      dataInicioPausaFormatada,
      ocCliente || null,
      id
    ];

    const result = await client.query(pedidoSql, pedidoValues);
    if (result.rows.length === 0) {
      throw new Error('Pedido não encontrado');
    }
    const pedidoAtualizado = result.rows[0];

    if (status === 'concluido') {
      const updateItensSql = `
        UPDATE itens_pedidos
        SET quantidadeEntregue = quantidadePedido
        WHERE pedido_id = $1
        RETURNING *
      `;
      const itensResult = await client.query(updateItensSql, [id]);

      const historicoSql = `
        INSERT INTO historico_entregas (pedido_id, item_id, quantidadeEntregue, dataEdicao)
        VALUES ($1, $2, $3, $4)
        RETURNING *
      `;
      const dataEdicao = formatDateToLocalISO(new Date(), 'historico');
      for (const item of itensResult.rows) {
        const quantidadeEntregue = item.quantidadepedido;
        if (quantidadeEntregue > 0) {
          await client.query(historicoSql, [id, item.id, quantidadeEntregue, dataEdicao]);
        }
      }

      // Concluir o pedido não pode deixar etapa pra trás: fecha (com o tempo acumulado até
      // agora) qualquer execução ainda em_andamento/pausada dos itens desse pedido — senão
      // ela vira órfã, some do "Acompanhar Produção" (que só lista pedidos novo/andamento) e
      // fica com o cronômetro rodando pra sempre no painel "Em Execução Agora".
      const itemIds = itensResult.rows.map((item) => item.id);
      if (itemIds.length > 0) {
        const execucoesAbertas = await client.query(
          "SELECT * FROM execucoes_etapa WHERE item_pedido_id = ANY($1::int[]) AND status != 'concluido'",
          [itemIds]
        );
        for (const exec of execucoesAbertas.rows) {
          let tempoFinal = Number(exec.tempoacumulado) || 0;
          if (exec.status === 'em_andamento') {
            tempoFinal += calcularTempoSegundos(exec.datapausada || exec.inicio, dataEdicao);
            trechosParaFechar.push(exec.id);
            dataFechamentoTrechos = dataEdicao;
          }
          await client.query(
            "UPDATE execucoes_etapa SET status = 'concluido', tempoAcumulado = $1, dataConclusao = $2, quantidadeProduzida = COALESCE(quantidadeProduzida, 0) WHERE id = $3",
            [tempoFinal, dataEdicao, exec.id]
          );
        }
      }
    }

    if (itens && Array.isArray(itens)) {
      const itensExistentes = await client.query('SELECT * FROM itens_pedidos WHERE pedido_id = $1', [id]);
      const itensExistentesMap = new Map(itensExistentes.rows.map(item => [item.codigodesenho, item]));

      const itemSql = `
        UPDATE itens_pedidos
        SET codigoDesenho = $1, quantidadePedido = $2, quantidadeEntregue = $3, chicote_id = $4, valorUnitario = $5
        WHERE pedido_id = $6 AND id = $7
        RETURNING *
      `;
      const insertItemSql = `
        INSERT INTO itens_pedidos (pedido_id, codigoDesenho, quantidadePedido, quantidadeEntregue, chicote_id, valorUnitario)
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING *
      `;
      const historicoSql = `
        INSERT INTO historico_entregas (pedido_id, item_id, quantidadeEntregue, dataEdicao)
        VALUES ($1, $2, $3, $4)
        RETURNING *
      `;

      for (const item of itens) {
        const { id: itemId, codigoDesenho, quantidadePedido, quantidadeEntregue, chicoteId, valorUnitario } = item;
        let updatedItem;
        const itemExistente = itensExistentesMap.get(codigoDesenho);
        if (itemExistente) {
          const quantidadeEntregueAnterior = itemExistente.quantidadeentregue || 0;
          // Concluir o pedido sempre zera o saldo (ver bloco acima), então aqui não pode
          // confiar na quantidadeEntregue que veio no corpo da requisição — ela reflete o
          // que o formulário tinha antes de concluir e sobrescreveria o saldo já zerado.
          const novaQuantidadeEntregue = status === 'concluido'
            ? parseInt(quantidadePedido, 10)
            : parseInt(quantidadeEntregue || 0, 10);
          const quantidadeAdicionada = novaQuantidadeEntregue - quantidadeEntregueAnterior;
          // Se o formulário não mandar chicoteId/valorUnitario (undefined), preserva o que já existia
          const chicoteIdFinal = chicoteId !== undefined ? (chicoteId || null) : itemExistente.chicote_id;
          const valorUnitarioFinal = valorUnitario !== undefined ? (valorUnitario === '' ? null : valorUnitario) : itemExistente.valorunitario;

          const itemResult = await client.query(itemSql, [
            codigoDesenho,
            quantidadePedido,
            novaQuantidadeEntregue,
            chicoteIdFinal,
            valorUnitarioFinal,
            id,
            itemExistente.id
          ]);
          updatedItem = itemResult.rows[0];

          if (quantidadeAdicionada > 0) {
            const dataEdicao = formatDateToLocalISO(new Date(), 'historico');
            await client.query(historicoSql, [
              id,
              updatedItem.id,
              quantidadeAdicionada,
              dataEdicao
            ]);
          }
        } else {
          const quantidadeEntregueInicial = status === 'concluido'
            ? parseInt(quantidadePedido, 10)
            : (quantidadeEntregue || 0);
          const itemResult = await client.query(insertItemSql, [
            id,
            codigoDesenho,
            quantidadePedido,
            quantidadeEntregueInicial,
            chicoteId || null,
            valorUnitario !== undefined && valorUnitario !== '' ? valorUnitario : null
          ]);
          updatedItem = itemResult.rows[0];

          if (quantidadeEntregueInicial > 0) {
            const dataEdicao = formatDateToLocalISO(new Date(), 'historico');
            await client.query(historicoSql, [
              id,
              updatedItem.id,
              quantidadeEntregueInicial,
              dataEdicao
            ]);
          }
        }
      }

      const codigosEnviados = new Set(itens.map(item => item.codigoDesenho));
      for (const itemExistente of itensExistentes.rows) {
        if (!codigosEnviados.has(itemExistente.codigodesenho)) {
          console.log(`PUT /pedidos/${id} - Excluindo item ${itemExistente.id} (código: ${itemExistente.codigodesenho}) do pedido ${id}, pois não está mais na lista.`);
          await client.query('DELETE FROM itens_pedidos WHERE id = $1', [itemExistente.id]);
        }
      }
    }

    await client.query('COMMIT');
    await fecharTrechos(trechosParaFechar, dataFechamentoTrechos);

    const itensSql = 'SELECT * FROM itens_pedidos WHERE pedido_id = $1';
    const itensResult = await client.query(itensSql, [id]);
    const pedidoComItens = { 
      ...pedidoAtualizado, 
      numeroOS: pedidoAtualizado.numeroos,
      dataEntrada: pedidoAtualizado.dataentrada,
      previsaoEntrega: pedidoAtualizado.previsaoentrega,
      dataConclusao: pedidoAtualizado.dataconclusao,
      dataPausada: pedidoAtualizado.datapausada,
      dataInicioPausa: pedidoAtualizado.datainiciopausa,
      tempo: tempoFinal,
      tempoPausado: Number(tempoPausado) || 0,
      pausado: pausado || '0',
      itens: itensResult.rows.map(item => ({
        ...item,
        codigoDesenho: item.codigodesenho,
        quantidadePedido: item.quantidadepedido,
        quantidadeEntregue: item.quantidadeentregue
      }))
    };

    res.status(200).json(pedidoComItens);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Erro ao atualizar pedido:', error.message, 'Stack:', error.stack);
    res.status(500).json({ message: 'Erro ao atualizar pedido', error: error.message, stack: error.stack });
  } finally {
    client.release();
  }
});

app.delete('/pedidos/:id', async (req, res) => {
  const id = parseInt(req.params.id);

  try {
    const result = await pool.query('DELETE FROM pedidos WHERE id = $1', [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ message: 'Pedido não encontrado' });
    }
    res.status(204).send();
  } catch (error) {
    console.error('Erro ao excluir pedido:', error.message, 'Stack:', error.stack);
    res.status(500).json({ message: 'Erro ao excluir pedido', error: error.message, stack: error.stack });
  }
});

app.post('/pedidos', async (req, res) => {
  const { empresa, numeroOS, dataEntrada, previsaoEntrega, responsavel, status, inicio, itens, ocCliente } = req.body;

  if (!empresa || !numeroOS || !dataEntrada || !previsaoEntrega || !status || !inicio || !Array.isArray(itens) || itens.length === 0) {
    return res.status(400).json({ message: 'Campos obrigatórios ausentes ou itens inválidos' });
  }

  for (const item of itens) {
    if (!item.codigoDesenho || item.codigoDesenho.trim() === '' || item.quantidadePedido === undefined || item.quantidadePedido === null || item.quantidadePedido === '') {
      return res.status(400).json({ message: 'Todos os itens devem ter código e quantidade pedida válidos' });
    }
    item.quantidadePedido = parseInt(item.quantidadePedido, 10);
    item.quantidadeEntregue = parseInt(item.quantidadeEntregue || 0, 10);
    if (isNaN(item.quantidadePedido) || item.quantidadePedido < 0) {
      return res.status(400).json({ message: 'Quantidade pedida deve ser um número positivo' });
    }
    item.valorUnitario = item.valorUnitario !== undefined && item.valorUnitario !== null && item.valorUnitario !== ''
      ? parseFloat(item.valorUnitario)
      : null;
    if (item.valorUnitario !== null && (isNaN(item.valorUnitario) || item.valorUnitario < 0)) {
      return res.status(400).json({ message: 'Valor unitário deve ser um número não negativo' });
    }
  }

  const inicioFormatado = converterFormatoData(inicio);
  const empresaResolvida = await resolverNomeEmpresa(empresa);

  const pedidoSql = `
    INSERT INTO pedidos (empresa, numeroOS, dataEntrada, previsaoEntrega, responsavel, status, inicio, tempo, tempoPausado, pausado, ocCliente)
    VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 0, 0, $8)
    RETURNING id
  `;
  const pedidoValues = [empresaResolvida, numeroOS, dataEntrada, previsaoEntrega, responsavel || null, status, inicioFormatado, ocCliente || null];

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const result = await client.query(pedidoSql, pedidoValues);
    const pedidoId = result.rows[0]?.id;
    if (!pedidoId) {
      throw new Error('Falha ao inserir pedido: ID não retornado');
    }

    const itemSql = `
      INSERT INTO itens_pedidos (pedido_id, codigoDesenho, quantidadePedido, quantidadeEntregue, chicote_id, valorUnitario)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING id
    `;
    const historicoSql = `
      INSERT INTO historico_entregas (pedido_id, item_id, quantidadeEntregue, dataEdicao)
      VALUES ($1, $2, $3, $4)
      RETURNING *
    `;

    for (const item of itens) {
      const { codigoDesenho, quantidadePedido, quantidadeEntregue, chicoteId, valorUnitario } = item;
      const itemResult = await client.query(itemSql, [pedidoId, codigoDesenho, quantidadePedido, quantidadeEntregue || 0, chicoteId || null, valorUnitario]);
      if (!itemResult.rows || itemResult.rows.length === 0) {
        throw new Error('Falha ao inserir item: Nenhum ID retornado');
      }
      const itemId = itemResult.rows[0].id;
      if (quantidadeEntregue > 0) {
        const dataEdicao = formatDateToLocalISO(new Date(), 'historico');
        await client.query(historicoSql, [pedidoId, itemId, quantidadeEntregue, dataEdicao]);
      }
    }

    await client.query('COMMIT');

    const novoPedido = {
      id: pedidoId,
      empresa: empresaResolvida,
      numeroOS,
      dataEntrada,
      previsaoEntrega,
      responsavel,
      status,
      inicio: inicioFormatado,
      tempo: 0,
      tempoPausado: 0,
      pausado: '0',
      ocCliente: ocCliente || null,
      itens
    };
    res.status(201).json(novoPedido);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Erro ao processar pedido:', error.message, 'Stack:', error.stack);
    res.status(500).json({ message: 'Erro ao processar pedido', error: error.message, stack: error.stack });
  } finally {
    client.release();
  }
});

app.post('/enviar-email', async (req, res) => {
  const { pedido, observacao, quantidadesEditadas } = req.body;

  if (!pedido || !pedido.numeroOS) {
    return res.status(400).json({ message: `Dados do pedido inválidos ou número da ${empresaConfig.sigla()} não fornecido` });
  }

  const pedidoFormatado = {
    ...pedido,
    inicio: converterFormatoData(pedido.inicio),
    dataConclusao: pedido.dataConclusao ? converterFormatoData(pedido.dataConclusao) : null,
  };

  const subject = observacao
    ? `Observação sobre Pedido ${pedidoFormatado.numeroOS}`
    : `Atualização de Pedido ${pedidoFormatado.numeroOS} - Status: ${pedidoFormatado.status || 'Desconhecido'}`;

  const emailText = montarEmail(pedidoFormatado, pedidoFormatado.itens || [], observacao, quantidadesEditadas);

  const destinatarios = empresaConfig.destinatariosAlerta();

  if (destinatarios.length === 0) {
    return res.status(400).json({ message: 'Nenhum e-mail de alerta configurado (Configurações → E-mails de alerta).' });
  }

  try {
    for (const [index, destinatario] of destinatarios.entries()) {
      const mailOptions = {
        ...empresaConfig.remetente(),
        to: destinatario,
        subject,
        text: emailText,
      };
      await transporter.sendMail(mailOptions);
    }

    if (observacao && observacao.trim()) {
      const dataEdicao = formatDateToLocalISO(new Date(), 'historico_observacao');
      const observacaoSql = `
        INSERT INTO historico_observacoes (pedido_id, observacao, dataEdicao)
        VALUES ($1, $2, $3)
        RETURNING *
      `;
      await pool.query(observacaoSql, [pedido.id, observacao.trim(), dataEdicao]);
    }

    const rotaPorStatus = { novo: '/pedidos/novos', andamento: '/', concluido: '/pedidos/concluidos' };
    await criarNotificacao({
      tipo: 'pedido',
      titulo: subject,
      mensagem: `${pedidoFormatado.empresa || ''} — ${empresaConfig.sigla()} ${pedidoFormatado.numeroOS}`.trim(),
      rota: rotaPorStatus[pedidoFormatado.status] || '/',
    });

    const itensProntosParaFaturar = (pedidoFormatado.itens || []).filter(
      (item) => item.valorUnitario != null && (item.quantidadeEntregue || 0) > 0
    );
    if (itensProntosParaFaturar.length > 0) {
      await criarNotificacao({
        tipo: 'financeiro_faturar',
        titulo: `Itens prontos pra faturar — Pedido ${pedidoFormatado.numeroOS}`,
        mensagem: `${pedidoFormatado.empresa || ''}: ${itensProntosParaFaturar.map((i) => i.codigoDesenho).join(', ')}`,
        rota: `/financeiro/${encodeURIComponent(pedidoFormatado.empresa || '')}`,
      });

      // E-mail ao financeiro só se o campo estiver preenchido em Configurações;
      // vazio = comportamento antigo (só a notificação acima).
      const emailFinanceiro = empresaConfig.obter().emailFinanceiro;
      if (emailFinanceiro) {
        const linhas = itensProntosParaFaturar.map((i) =>
          `- ${i.codigoDesenho}: ${i.quantidadeEntregue} entregue(s) de ${i.quantidadePedido}`);
        try {
          await transporter.sendMail({
            ...empresaConfig.remetente(),
            to: emailFinanceiro,
            subject: `Itens prontos pra faturar — Pedido ${pedidoFormatado.numeroOS}`,
            text: `Cliente: ${pedidoFormatado.empresa || 'Não informado'}\n${empresaConfig.sigla()}: ${pedidoFormatado.numeroOS}\n\nItens com entrega lançada e valor cadastrado:\n${linhas.join('\n')}`,
          });
        } catch (e) {
          console.error('Erro ao enviar e-mail ao financeiro:', e.message);
        }
      }
    }

    res.status(200).json({ message: 'E-mails enviados com sucesso' });
  } catch (error) {
    console.error('Erro ao enviar e-mails:', error.message, 'Stack:', error.stack);
    res.status(500).json({ message: 'Erro ao enviar e-mails', error: error.message, stack: error.stack });
  }
});

// Módulo de Compras (cadastros de itens/fornecedores e, nas próximas etapas, XML, solicitações e cotações).
const { registrarCompras } = require('./compras');
registrarCompras(app, { db, pool, formatDateToLocalISO, transporter, emailRemetente: process.env.EMAIL_USER, criarNotificacao });
const { registrarMetaFaturamento } = require('./metaFaturamento');
// Configurações da empresa (nome, logo, e-mails…) — leitura/gravação só para admin.
empresaConfig.registrarEmpresaConfig(app, { exigirAuth });
registrarMetaFaturamento(app, { db, formatDateToLocalISO });

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor rodando na porta ${PORT}`);
});
// Módulo de Compras — etapa 5: ler as respostas dos fornecedores e montar o comparativo.
//
// Fluxo (disparado pelo botão "Verificar respostas" na tela de Solicitações):
//  1. Conecta por IMAP na caixa de Compras (a mesma conta que envia as cotações).
//  2. Pega os e-mails recebidos desde a cotação mais antiga ainda sem resposta e casa cada um
//     com o envio certo: pelo código no assunto ([COT-000045]), pelo In-Reply-To/References
//     (Message-ID guardado no envio) ou, por último, pelo remetente quando só existe UMA
//     cotação pendente pra aquele endereço.
//  3. Manda o e-mail (texto + anexos PDF/imagem/planilha) pro Claude, junto com a lista de
//     itens que foram pedidos naquele envio, e recebe JSON estruturado: preço unitário e prazo
//     por item (pela referência S000123) e as condições gerais (pagamento, frete, validade).
//  4. Grava em compras_cotacoes (por item) e compras_cotacao_envios (condições gerais) e muda a
//     solicitação pra "cotada". Cada e-mail lido fica em compras_respostas (Message-ID único),
//     então verificar de novo não reprocessa nem gasta IA à toa.
//
// Valor corrigido à mão na tela (editado_manualmente) nunca é sobrescrito por uma releitura.

const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { gerarPedidoPdf } = require('./pedidoPdf');
const XLSX = require('xlsx');
const AnthropicSdk = require('@anthropic-ai/sdk');

const Anthropic = AnthropicSdk.default || AnthropicSdk;

// Modelo da IA. Padrão: Haiku 5.5 (escolha do usuário — bem mais barato). Pra usar o Opus 5.5
// (mais preciso em PDF bagunçado / conversão de unidade), defina COMPRAS_MODELO_IA=claude-opus-5-5 no Render.
const modeloIA = () => process.env.COMPRAS_MODELO_IA || 'claude-haiku-5-5';
// Fallback do servidor em caso de recusa: só existe nesses modelos (o Haiku não tem).
const MODELOS_COM_FALLBACK = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5'];
const LIMITE_ANEXO_BYTES = 8 * 1024 * 1024;
const MAX_ANEXOS = 6;
const TIPOS_IMAGEM = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const TIPOS_PLANILHA = [
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
];

// Preço final por unidade: o preço cotado + o que ele disse que é "por fora".
// IPI com % mas sem dizer se é incluso conta como por fora (é assim que "R$ 80 + 9% IPI" é lido).
const arred4 = (n) => Math.round(n * 10000) / 10000;
const calcularPrecoFinal = (c) => {
  if (c.preco_unitario == null) return null;
  const preco = Number(c.preco_unitario);
  let final = preco;
  const ipi = c.ipi_percentual == null ? null : Number(c.ipi_percentual);
  if (ipi && c.ipi_incluso !== true) final += (preco * ipi) / 100;
  if (c.icms_st_incluso !== true) {
    if (c.icms_st_valor_unitario != null) final += Number(c.icms_st_valor_unitario);
    else if (c.icms_st_percentual != null) final += (preco * Number(c.icms_st_percentual)) / 100;
  }
  return arred4(final);
};

const referenciaSolicitacao = (id) => `S${String(id).padStart(6, '0')}`;
const idDaReferencia = (ref) => {
  const m = String(ref || '').match(/S?0*(\d+)/i);
  return m ? Number(m[1]) : null;
};
const normalizarMessageId = (v) => String(v || '').trim().replace(/^<|>$/g, '').toLowerCase();
const emailMinusculo = (v) => String(v || '').trim().toLowerCase();
// O fornecedor pode ter vários e-mails ("a@x.com, b@x.com"): a resposta pode vir de qualquer um.
const listaEmails = (v) => String(v || '').split(/[\s,;]+/).map(emailMinusculo).filter(Boolean);

// ---------- Tabelas ----------
const inicializarTabelasRespostas = async (db) => {
  const colunasCotacao = [
    'preco_unitario NUMERIC(14, 4)',
    'prazo_entrega_dias INTEGER',
    'disponivel BOOLEAN',
    'observacao TEXT',
    'resposta_id INTEGER',
    'respondido_em TEXT',
    'editado_manualmente BOOLEAN NOT NULL DEFAULT false',
    // Impostos como o fornecedor cotou ("R$ 80 + 9% IPI"). incluso: true = já está no preço,
    // false = por fora (soma no preço final), null = ele não disse.
    'ipi_percentual NUMERIC(6, 2)',
    'ipi_incluso BOOLEAN',
    'icms_st_percentual NUMERIC(6, 2)',
    'icms_st_valor_unitario NUMERIC(14, 4)',
    'icms_st_incluso BOOLEAN',
    // Preço e unidade exatamente como o fornecedor escreveu (ex.: R$ 0,08 / peça), pra conferir
    // a conversão que a IA fez pra unidade pedida (ex.: R$ 80,00 / milheiro).
    'preco_cotado NUMERIC(14, 6)',
    'unidade_cotada TEXT',
    // Fornecedor escolhido: no máximo uma cotação aprovada por solicitação.
    'aprovada BOOLEAN NOT NULL DEFAULT false',
    'aprovada_em TEXT',
    'aprovada_por TEXT',
    // Pedido de compra mandado ao fornecedor ao aprovar (código PED-000123 = id da cotação).
    'pedido_codigo TEXT',
    'pedido_status TEXT',
    'pedido_enviado_em TEXT',
    'pedido_message_id TEXT',
    'pedido_erro TEXT',
  ];
  for (const c of colunasCotacao) await db.run(`ALTER TABLE compras_cotacoes ADD COLUMN IF NOT EXISTS ${c}`);
  const colunasEnvio = ['condicao_pagamento TEXT', 'frete TEXT', 'validade_proposta TEXT', 'observacoes_resposta TEXT', 'respondido_em TEXT'];
  for (const c of colunasEnvio) await db.run(`ALTER TABLE compras_cotacao_envios ADD COLUMN IF NOT EXISTS ${c}`);
  // Cada e-mail lido da caixa. status: processada | sem_vinculo | nao_cotacao | erro
  await db.run(`
    CREATE TABLE IF NOT EXISTS compras_respostas (
      id SERIAL PRIMARY KEY,
      message_id TEXT NOT NULL,
      envio_id INTEGER REFERENCES compras_cotacao_envios(id),
      remetente TEXT,
      assunto TEXT,
      recebido_em TEXT,
      corpo TEXT,
      anexos TEXT,
      extracao TEXT,
      status TEXT NOT NULL,
      erro TEXT,
      processado_em TEXT NOT NULL
    )
  `);
  await db.run('CREATE UNIQUE INDEX IF NOT EXISTS compras_respostas_message_id_idx ON compras_respostas (message_id)');
  // Histórico de preço também recebe as compras APROVADAS no comparativo (não só notas de XML).
  await db.run('ALTER TABLE compras_historico_precos ADD COLUMN IF NOT EXISTS cotacao_id INTEGER');
  // Aprovações feitas antes disso entram no histórico agora (uma vez: só as que ainda não estão).
  const aprovadas = await db.all('SELECT id FROM compras_cotacoes WHERE aprovada = true');
  const jaNoHistorico = new Set((await db.all('SELECT cotacao_id FROM compras_historico_precos WHERE cotacao_id IS NOT NULL')).map((h) => h.cotacao_id));
  for (const a of aprovadas) if (!jaNoHistorico.has(a.id)) await registrarPrecoAprovado(db, a.id);
};

// Último preço do item = a compra mais recente do histórico (nota ou pedido aprovado).
const recalcularUltimoPreco = async (db, itemId) => {
  const ultima = await db.get(
    'SELECT valor_unitario, data_compra FROM compras_historico_precos WHERE item_id = $1 ORDER BY data_compra DESC, id DESC LIMIT 1',
    [itemId]
  );
  await db.run('UPDATE compras_itens SET ultimo_preco = $1, data_ultima_compra = $2 WHERE id = $3',
    [ultima ? ultima.valor_unitario : null, ultima ? ultima.data_compra : null, itemId]);
};

// Grava no histórico a compra aprovada (preço sem impostos, como nas notas) e atualiza o último preço.
const registrarPrecoAprovado = async (db, cotacaoId) => {
  const c = await db.get(
    `SELECT c.id, c.fornecedor_id, c.preco_unitario, c.aprovada_em, s.item_id, s.quantidade, i.unidade, v.codigo_no_fornecedor
     FROM compras_cotacoes c
     JOIN compras_solicitacoes s ON s.id = c.solicitacao_id
     JOIN compras_itens i ON i.id = s.item_id
     LEFT JOIN compras_item_fornecedor v ON v.item_id = s.item_id AND v.fornecedor_id = c.fornecedor_id
     WHERE c.id = $1`,
    [cotacaoId]
  );
  if (!c || c.preco_unitario == null) return;
  await db.run('DELETE FROM compras_historico_precos WHERE cotacao_id = $1', [cotacaoId]);
  const preco = Number(c.preco_unitario);
  const qtd = Number(c.quantidade);
  await db.run(
    `INSERT INTO compras_historico_precos (item_id, fornecedor_id, nota_id, cotacao_id, codigo_no_fornecedor, descricao_na_nota,
       unidade, quantidade, valor_unitario, valor_total, data_compra)
     VALUES ($1, $2, NULL, $3, $4, NULL, $5, $6, $7, $8, $9)`,
    [c.item_id, c.fornecedor_id, c.id, c.codigo_no_fornecedor, c.unidade, qtd, preco, Math.round(preco * qtd * 100) / 100, c.aprovada_em]
  );
  await recalcularUltimoPreco(db, c.item_id);
};

// Desfazer aprovação: tira a compra do histórico e volta o último preço.
const removerPrecoAprovado = async (db, cotacaoId) => {
  const h = await db.get('SELECT item_id FROM compras_historico_precos WHERE cotacao_id = $1', [cotacaoId]);
  if (!h) return;
  await db.run('DELETE FROM compras_historico_precos WHERE cotacao_id = $1', [cotacaoId]);
  await recalcularUltimoPreco(db, h.item_id);
};

// ---------- IA ----------
// Campo que aceita null: anyOf (forma suportada pela saída estruturada da API).
const anulavel = (type, description) => ({ anyOf: [{ type }, { type: 'null' }], ...(description ? { description } : {}) });

const SCHEMA_EXTRACAO = {
  type: 'object',
  properties: {
    eh_resposta_de_cotacao: {
      type: 'boolean',
      description: 'false se o e-mail não traz cotação (resposta automática de ausência, só "recebido", recusa genérica sem preços, etc.)',
    },
    itens: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          referencia: { type: 'string', description: 'Referência do item pedido, no formato S000123' },
          preco_unitario: anulavel('number', 'Preço por unidade pedida, em R$, como cotado (sem somar impostos por fora). null se não informado'),
          preco_cotado: anulavel('number', 'O preço exatamente como o fornecedor escreveu, na unidade dele, antes de qualquer conversão. null se não informado'),
          unidade_cotada: anulavel('string', 'A unidade em que ele cotou, curta: peça, milheiro, cento, metro, rolo 100 m, caixa 500... null se ele não disse'),
          ipi_percentual: anulavel('number', 'Alíquota de IPI em % (ex.: 9). null se não mencionou IPI'),
          ipi_incluso: anulavel('boolean', 'true se o preço já inclui IPI; false se o IPI é por fora (+ IPI, mais IPI, IPI à parte); null se não disse'),
          icms_st_percentual: anulavel('number', 'ICMS-ST em % sobre o preço, se ele informou assim. null caso contrário'),
          icms_st_valor_unitario: anulavel('number', 'Valor de ICMS-ST por unidade pedida, em R$, se ele informou em valor. null caso contrário'),
          icms_st_incluso: anulavel('boolean', 'true se o preço já inclui a ST; false se é por fora; null se não mencionou ST'),
          prazo_entrega_dias: anulavel('integer', 'Prazo em dias. Pronta entrega/imediato = 0. null se não informado'),
          disponivel: { type: 'boolean', description: 'false se o fornecedor disse que não tem ou não fornece o item' },
          observacao: anulavel('string', 'Ressalvas curtas: embalagem mínima, dias úteis, conversão de unidade, item similar oferecido...'),
        },
        required: ['referencia', 'preco_unitario', 'preco_cotado', 'unidade_cotada', 'ipi_percentual', 'ipi_incluso', 'icms_st_percentual', 'icms_st_valor_unitario', 'icms_st_incluso',
          'prazo_entrega_dias', 'disponivel', 'observacao'],
        additionalProperties: false,
      },
    },
    condicao_pagamento: anulavel('string'),
    frete: anulavel('string', 'CIF, FOB ou o texto que o fornecedor usou'),
    validade_proposta: anulavel('string'),
    observacoes_gerais: anulavel('string'),
  },
  required: ['eh_resposta_de_cotacao', 'itens', 'condicao_pagamento', 'frete', 'validade_proposta', 'observacoes_gerais'],
  additionalProperties: false,
};

// Função (não constante) porque o nome da empresa vem de Configurações e pode mudar sem reiniciar.
const instrucoesIA = () => `Você lê respostas de fornecedores a pedidos de cotação do setor de Compras da empresa ${nomeEmpresa()} e extrai os valores para um comparativo.

Você recebe a lista dos itens que foram pedidos naquele e-mail, cada um com a referência (S000123), a descrição, a quantidade e a unidade, e depois a resposta do fornecedor (texto do e-mail e, às vezes, anexos como PDF, imagem ou planilha).

Regras:
- Devolva uma entrada para cada item pedido, pela referência. Se o fornecedor não manteve as referências, case pela descrição, pelo código dele ou pela ordem dos itens.
- O preço é o preço unitário em reais na unidade que pedimos. Se ele cotou em outra unidade (milheiro, rolo de 100 m, caixa com 500), converta quando a conta for inequívoca e explique em observacao; se não der para converter com segurança, deixe preco_unitario null e explique em observacao.
- Sempre preencha preco_cotado e unidade_cotada com o que ele escreveu, mesmo quando não houver conversão (aí preco_cotado = preco_unitario e unidade_cotada = a unidade pedida). Exemplo: pedimos em milheiro e ele respondeu "R$ 0,08 a peça" → preco_cotado 0.08, unidade_cotada "peça", preco_unitario 80.
- Impostos: preco_unitario é o valor cotado, sem somar nada. "R$ 80 + 9% IPI" = preco_unitario 80, ipi_percentual 9, ipi_incluso false. "R$ 85 com IPI incluso" = preco_unitario 85, ipi_incluso true (ipi_percentual se ele informou). O mesmo para ICMS-ST ("+ ST", "ST inclusa"), em % ou em valor por unidade (converta para a unidade pedida). Se ele não falou do imposto, deixe os campos dele null — não suponha.
- Prazo em dias corridos como número. "Pronta entrega"/"imediato" = 0. Se ele disse dias úteis, use o número informado e anote "dias úteis" em observacao. Data de entrega vira a diferença em dias a partir da data do e-mail.
- Nunca invente valor: o que não foi informado fica null. O e-mail costuma trazer o nosso pedido original citado embaixo, com os campos vazios ("Preço unitário (R$):") — isso é o modelo que enviamos, não é resposta.
- Se ele disse que não trabalha com o item ou não tem, disponivel = false.
- Condições gerais (pagamento, frete, validade, observações) valem para a proposta inteira; copie de forma curta, como o fornecedor escreveu.`;

const lerPlanilhaComoTexto = (buffer) => {
  try {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    return wb.SheetNames.map((nome) => `# Planilha: ${nome}\n${XLSX.utils.sheet_to_csv(wb.Sheets[nome])}`).join('\n\n').slice(0, 60000);
  } catch (e) {
    return null;
  }
};

// Anexos que a IA consegue ler. O resto só aparece pelo nome no texto.
const montarAnexosParaIA = (anexos) => {
  const blocos = [];
  const usados = [];
  for (const a of anexos || []) {
    if (blocos.length >= MAX_ANEXOS) break;
    if (!a.content || a.size > LIMITE_ANEXO_BYTES) continue;
    const tipo = String(a.contentType || '').toLowerCase();
    const nome = a.filename || 'anexo';
    if (tipo === 'application/pdf' || /\.pdf$/i.test(nome)) {
      blocos.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: a.content.toString('base64') }, title: nome });
      usados.push(nome);
    } else if (TIPOS_IMAGEM.includes(tipo) && a.contentDisposition !== 'inline') {
      blocos.push({ type: 'image', source: { type: 'base64', media_type: tipo, data: a.content.toString('base64') } });
      usados.push(nome);
    } else if (TIPOS_PLANILHA.includes(tipo) || /\.(xlsx?|csv)$/i.test(nome)) {
      const texto = lerPlanilhaComoTexto(a.content);
      if (texto) {
        blocos.push({ type: 'text', text: `Anexo ${nome}:\n${texto}` });
        usados.push(nome);
      }
    }
  }
  return { blocos, usados };
};

const extrairComIA = async ({ clienteIA, envio, itensPedidos, email }) => {
  const listaItens = itensPedidos
    .map((i) => `- ${referenciaSolicitacao(i.solicitacao_id)}: ${i.descricao}${i.codigo_no_fornecedor ? ` (código do fornecedor: ${i.codigo_no_fornecedor})` : ''} — ${Number(i.quantidade)} ${i.unidade || ''}`.trim())
    .join('\n');
  const { blocos } = montarAnexosParaIA(email.anexos);
  const texto = [
    `Cotação ${envio.codigo}, enviada em ${envio.enviado_em}.`,
    'Itens pedidos neste e-mail:',
    listaItens,
    '',
    `Resposta recebida em ${email.recebidoEm || '(data desconhecida)'} de ${email.remetente}.`,
    `Assunto: ${email.assunto}`,
    email.nomesAnexos.length ? `Anexos: ${email.nomesAnexos.join(', ')}` : 'Sem anexos.',
    '',
    'Texto do e-mail:',
    (email.corpo || '(vazio)').slice(0, 60000),
  ].join('\n');

  const modelo = modeloIA();
  const comFallback = MODELOS_COM_FALLBACK.includes(modelo);
  const resposta = await clienteIA.beta.messages.create({
    model: modelo,
    max_tokens: 16000,
    ...(comFallback ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA_EXTRACAO } },
    system: instrucoesIA(),
    messages: [{ role: 'user', content: [...blocos, { type: 'text', text: texto }] }],
  });

  if (resposta.stop_reason === 'refusal') throw new Error('A IA recusou ler este e-mail.');
  if (resposta.stop_reason === 'max_tokens') throw new Error('Resposta da IA cortada (limite de tamanho).');
  const bloco = resposta.content.find((b) => b.type === 'text');
  if (!bloco) throw new Error('A IA não devolveu texto.');
  return JSON.parse(bloco.text);
};

// Datas gravadas no banco são texto no horário de Brasília ('2026-12-04 09:58:14').
const dataLocal = (texto) => new Date(`${String(texto).slice(0, 19).replace(' ', 'T')}-03:00`);
// Confirmação de leitura, resposta automática de férias etc. — nem chega na IA.
const ehAvisoAutomatico = (assunto) =>
  /^\s*(read|lida|lido|leitura|auto(matic)?[ -]?reply|resposta autom[áa]tica|out of office|fora do escrit[óo]rio|ausente|aus[êe]ncia|f[ée]rias|delivery status|undeliverable|n[ãa]o entregue)\b/i.test(String(assunto || ''));

// ---------- IMAP ----------
// Busca na caixa de entrada os e-mails desde `desde` e devolve só os que podem ser resposta
// de cotação (o filtro barato é pelo envelope; o conteúdo só é baixado dos candidatos).
const buscarEmailsCandidatos = async ({ criarClienteImap, desde, ehCandidato }) => {
  const cliente = criarClienteImap();
  await cliente.connect();
  const emails = [];
  try {
    const trava = await cliente.getMailboxLock('INBOX');
    try {
      const candidatos = [];
      for await (const msg of cliente.fetch({ since: desde }, { uid: true, envelope: true })) {
        if (ehCandidato(msg.envelope || {})) candidatos.push(msg.uid);
      }
      for (const uid of candidatos) {
        const msg = await cliente.fetchOne(String(uid), { source: true }, { uid: true });
        if (msg?.source) emails.push(await simpleParser(msg.source));
      }
    } finally {
      trava.release();
    }
  } finally {
    await cliente.logout().catch(() => {});
  }
  return emails;
};

// ---------- Pedido de compra (e-mail ao fornecedor aprovado) ----------
// Nome vem de Configurações (cache em memória, atualizado ao salvar).
const nomeEmpresa = () => require('./empresaConfig').obter().nome;
const codigoPedido = (cotacaoId) => `PED-${String(cotacaoId).padStart(6, '0')}`;
const moedaBr = (v) => (v == null ? '—' : Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', minimumFractionDigits: 2, maximumFractionDigits: 4 }));
const dataBr = (iso) => {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '—';
};
const qtdBr = (n) => Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 4 });
const pctBr = (n) => `${Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;

// d = linha de compras_cotacoes + dados da solicitação, item, fornecedor e envio (ver buscarDadosPedido).
const montarEmailPedido = (d) => {
  const codigo = codigoPedido(d.id);
  const unidade = d.unidade || 'un';
  const impostos = [];
  if (d.ipi_percentual != null) impostos.push(d.ipi_incluso === true ? `IPI incluso (${pctBr(d.ipi_percentual)})` : `+ ${pctBr(d.ipi_percentual)} de IPI`);
  if (d.icms_st_valor_unitario != null || d.icms_st_percentual != null) {
    const v = d.icms_st_valor_unitario != null ? moedaBr(d.icms_st_valor_unitario) : pctBr(d.icms_st_percentual);
    impostos.push(d.icms_st_incluso === true ? `ICMS-ST incluso (${v})` : `+ ICMS-ST ${v}`);
  }
  const precoFinal = calcularPrecoFinal(d);
  const total = precoFinal == null ? null : Math.round(precoFinal * Number(d.quantidade) * 100) / 100;
  const prazo = d.prazo_entrega_dias == null ? null : d.prazo_entrega_dias === 0 ? 'pronta entrega' : `${d.prazo_entrega_dias} dia(s)`;
  const assunto = `[${codigo}] Pedido de Compra ${nomeEmpresa()} – ${d.descricao}`;
  const corpo = [
    `Prezado(a) ${d.contato || d.nome_fantasia || d.razao_social},`,
    '',
    `Aprovamos a sua proposta${d.codigo_envio ? ` da cotação ${d.codigo_envio}` : ''}. Segue EM ANEXO (PDF) o nosso PEDIDO DE COMPRA ${codigo}.`,
    '',
    `Produto: ${d.descricao}${d.codigo_no_fornecedor ? ` (seu código: ${d.codigo_no_fornecedor})` : ''}`,
    `Quantidade: ${qtdBr(d.quantidade)} ${unidade}`,
    `Preço unitário: ${moedaBr(d.preco_unitario)} / ${unidade}${impostos.length ? ` (${impostos.join(', ')})` : ''}`,
    total != null ? `Valor total${impostos.some((t) => t.startsWith('+')) ? ' com impostos' : ''}: ${moedaBr(total)}` : null,
    prazo ? `Prazo de entrega combinado: ${prazo}` : null,
    d.transportadora ? `Transportadora: ${d.transportadora}` : null,
    '',
    `IMPORTANTE: o número deste pedido (${codigo}) deve constar na nota fiscal.`,
    'Por favor, CONFIRME O RECEBIMENTO deste pedido respondendo este e-mail.',
    '',
    'Atenciosamente,',
    `Setor de Compras — ${nomeEmpresa()}`,
  ].filter((l) => l !== null).join('\n');
  return { codigo, assunto, corpo };
};

const registrarRespostas = (app, { db, agora, erro500, contaImap, criarClienteImap, clienteIA, transporter, emailRemetente, criarNotificacao }) => {
  const imapConfigurado = Boolean(criarClienteImap || (contaImap?.user && contaImap?.pass));
  const fabricaImap = criarClienteImap || (() => new ImapFlow({
    host: contaImap.host,
    port: contaImap.port,
    secure: true,
    auth: { user: contaImap.user, pass: contaImap.pass },
    logger: false,
    // Sem isso, um host/porta errado deixa o botão "Lendo e-mails..." preso por minutos.
    connectionTimeout: 20000,
    greetingTimeout: 15000,
    socketTimeout: 60000,
  }));
  // Erro de IMAP em português, pra tela dizer o que conferir.
  const explicarErroImap = (e) => {
    const t = `${e?.message || ''} ${e?.responseText || ''} ${e?.code || ''}`;
    if (e?.authenticationFailed || /AUTHENTICATIONFAILED|Invalid credentials|LOGIN failed|authentication/i.test(t)) {
      return `A caixa de e-mail recusou o login (${contaImap?.host}). Confira COMPRAS_EMAIL_USER/COMPRAS_EMAIL_PASS no Render e se o IMAP está ativado na Zoho.`;
    }
    if (/ENOTFOUND|EAI_AGAIN/i.test(t)) return `Servidor de e-mail não encontrado (${contaImap?.host}). Confira COMPRAS_IMAP_HOST.`;
    if (/ETIMEDOUT|timeout|ECONNREFUSED|ECONNRESET/i.test(t)) return `Não conectou na caixa de e-mail (${contaImap?.host}:${contaImap?.port}). Confira host/porta do IMAP.`;
    return null;
  };
  let ia = clienteIA || null;
  const obterIA = () => {
    if (!ia && process.env.ANTHROPIC_API_KEY) ia = new Anthropic();
    return ia;
  };
  let verificando = false;

  // Envios que ainda valem a pena ler: têm pelo menos uma solicitação que não foi cancelada nem
  // comprada. Cotação de pedido cancelado/comprado não gasta IA nem prende e-mail do fornecedor.
  const enviosAtivos = async () => {
    const envios = await db.all("SELECT * FROM compras_cotacao_envios WHERE status = 'enviada' ORDER BY enviado_em");
    const vivos = await db.all(
      `SELECT DISTINCT c.envio_id FROM compras_cotacoes c JOIN compras_solicitacoes s ON s.id = c.solicitacao_id
       WHERE s.status IN ('aguardando_cotacao', 'em_cotacao', 'cotada')`
    );
    const ids = new Set(vivos.map((v) => v.envio_id));
    return envios.filter((e) => ids.has(e.id));
  };

  const casarEnvio = (email, envios, todosEnvios) => {
    const cod = String(email.assunto || '').match(/COT-(\d{6})/i);
    if (cod) {
      const e = todosEnvios.find((x) => x.codigo === `COT-${cod[1]}`);
      if (e) return e;
    }
    const refs = [email.inReplyTo, ...(email.references || [])].map(normalizarMessageId).filter(Boolean);
    if (refs.length) {
      const e = todosEnvios.find((x) => x.message_id && refs.includes(normalizarMessageId(x.message_id)));
      if (e) return e;
    }
    if (contaImap?.user && email.remetente === emailMinusculo(contaImap.user)) return null;
    // Sem código nem In-Reply-To: só vale e-mail do fornecedor que chegou DEPOIS da cotação
    // (senão notas fiscais e outros e-mails antigos do mesmo endereço viram "resposta").
    const recebido = email.data ? email.data.getTime() : null;
    const doRemetente = envios.filter((x) => listaEmails(x.email_destino).includes(email.remetente)
      && (recebido == null || recebido >= dataLocal(x.enviado_em).getTime()));
    return doRemetente.length === 1 ? doRemetente[0] : null;
  };

  const gravarResposta = async (dados) => {
    const existente = await db.get('SELECT id FROM compras_respostas WHERE message_id = $1', [dados.messageId]);
    const valores = [dados.envioId, dados.remetente, dados.assunto, dados.recebidoEm, dados.corpo, dados.anexos,
      dados.extracao, dados.status, dados.erro, agora('resposta-cotacao')];
    if (existente) {
      await db.run(
        `UPDATE compras_respostas SET envio_id = $1, remetente = $2, assunto = $3, recebido_em = $4, corpo = $5, anexos = $6,
           extracao = $7, status = $8, erro = $9, processado_em = $10 WHERE id = $11`,
        [...valores, existente.id]
      );
      return existente.id;
    }
    const nova = await db.get(
      `INSERT INTO compras_respostas (envio_id, remetente, assunto, recebido_em, corpo, anexos, extracao, status, erro, processado_em, message_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [...valores, dados.messageId]
    );
    return nova.id;
  };

  const aplicarExtracao = async ({ envio, respostaId, recebidoEm, extracao }) => {
    const cotacoes = await db.all('SELECT * FROM compras_cotacoes WHERE envio_id = $1', [envio.id]);
    const porSolicitacao = new Map(cotacoes.map((c) => [c.solicitacao_id, c]));
    let itensGravados = 0;
    const cotadas = new Set();
    for (const item of extracao.itens || []) {
      const cot = porSolicitacao.get(idDaReferencia(item.referencia));
      if (!cot || cot.editado_manualmente) continue;
      const preco = Number.isFinite(item.preco_unitario) && item.preco_unitario >= 0 ? item.preco_unitario : null;
      const prazo = Number.isInteger(item.prazo_entrega_dias) && item.prazo_entrega_dias >= 0 ? item.prazo_entrega_dias : null;
      const naoNeg = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
      const simNao = (v) => (typeof v === 'boolean' ? v : null);
      await db.run(
        `UPDATE compras_cotacoes SET preco_unitario = $1, prazo_entrega_dias = $2, disponivel = $3, observacao = $4,
           resposta_id = $5, respondido_em = $6, ipi_percentual = $7, ipi_incluso = $8, icms_st_percentual = $9,
           icms_st_valor_unitario = $10, icms_st_incluso = $11, preco_cotado = $12, unidade_cotada = $13 WHERE id = $14`,
        [preco, prazo, item.disponivel !== false, item.observacao || null, respostaId, recebidoEm,
          naoNeg(item.ipi_percentual), simNao(item.ipi_incluso), naoNeg(item.icms_st_percentual),
          naoNeg(item.icms_st_valor_unitario), simNao(item.icms_st_incluso), naoNeg(item.preco_cotado),
          typeof item.unidade_cotada === 'string' && item.unidade_cotada.trim() ? item.unidade_cotada.trim().slice(0, 60) : null, cot.id]
      );
      itensGravados += 1;
      if (preco != null) cotadas.add(cot.solicitacao_id);
    }
    await db.run(
      `UPDATE compras_cotacao_envios SET condicao_pagamento = $1, frete = $2, validade_proposta = $3, observacoes_resposta = $4, respondido_em = $5
       WHERE id = $6`,
      [extracao.condicao_pagamento || null, extracao.frete || null, extracao.validade_proposta || null, extracao.observacoes_gerais || null, recebidoEm, envio.id]
    );
    for (const id of cotadas) {
      await db.run(
        "UPDATE compras_solicitacoes SET status = 'cotada', atualizado_em = $1 WHERE id = $2 AND status IN ('aguardando_cotacao', 'em_cotacao')",
        [agora('resposta-cotacao'), id]
      );
    }
    return { itensGravados, solicitacoesCotadas: cotadas.size };
  };

  const verificar = async () => {
    const ativos = await enviosAtivos();
    const pendentes = ativos.filter((e) => !e.respondido_em);
    if (pendentes.length === 0) return { lidos: 0, processadas: [], mensagem: 'Nenhuma cotação aguardando resposta.' };
    const todosEnvios = await db.all("SELECT * FROM compras_cotacao_envios WHERE status = 'enviada'");
    const idsAtivos = new Set(ativos.map((e) => e.id));
    const jaLidas = await db.all("SELECT message_id FROM compras_respostas WHERE status <> 'erro'");
    const lidas = new Set(jaLidas.map((r) => r.message_id));
    const idsEnviados = new Set(todosEnvios.map((e) => normalizarMessageId(e.message_id)).filter(Boolean));
    // Endereço do fornecedor -> quando a cotação mais antiga dele foi enviada.
    const enviadoPorEndereco = new Map();
    for (const e of pendentes) {
      for (const end of listaEmails(e.email_destino)) {
        if (!enviadoPorEndereco.has(end)) enviadoPorEndereco.set(end, dataLocal(e.enviado_em).getTime());
      }
    }
    const desde = new Date(`${pendentes[0].enviado_em.slice(0, 10)}T00:00:00`);
    desde.setDate(desde.getDate() - 1);

    const ehCandidato = (env) => {
      const id = normalizarMessageId(env.messageId);
      if (!id || lidas.has(id)) return false;
      // A própria cotação que o app mandou (ela cai na caixa quando o fornecedor é o próprio e-mail
      // de Compras, como num teste) é reconhecida pelo Message-ID guardado no envio, não pelo remetente —
      // assim uma RESPOSTA enviada da mesma conta continua sendo lida.
      if (idsEnviados.has(id)) return false;
      if (ehAvisoAutomatico(env.subject)) return false;
      const de = emailMinusculo(env.from?.[0]?.address);
      const daPropriaConta = contaImap?.user && de === emailMinusculo(contaImap.user);
      const cod = String(env.subject || '').match(/COT-(\d{6})/i);
      if (cod) {
        const envio = todosEnvios.find((x) => x.codigo === `COT-${cod[1]}`);
        return Boolean(envio && idsAtivos.has(envio.id));
      }
      if (idsEnviados.has(normalizarMessageId(env.inReplyTo))) {
        const envio = todosEnvios.find((x) => normalizarMessageId(x.message_id) === normalizarMessageId(env.inReplyTo));
        return Boolean(envio && idsAtivos.has(envio.id));
      }
      if (daPropriaConta || !enviadoPorEndereco.has(de)) return false;
      const data = env.date ? new Date(env.date).getTime() : null;
      return data == null || data >= enviadoPorEndereco.get(de);
    };
    let emails;
    try {
      emails = await buscarEmailsCandidatos({ criarClienteImap: fabricaImap, desde, ehCandidato });
    } catch (e) {
      const explicacao = explicarErroImap(e);
      if (explicacao) throw Object.assign(new Error(explicacao), { status: 502 });
      throw e;
    }
    emails.sort((a, b) => (a.date?.getTime() || 0) - (b.date?.getTime() || 0));

    const processadas = [];
    for (const m of emails) {
      const email = {
        messageId: normalizarMessageId(m.messageId),
        remetente: emailMinusculo(m.from?.value?.[0]?.address),
        assunto: m.subject || '',
        recebidoEm: m.date ? m.date.toLocaleString('sv-SE', { timeZone: 'America/Sao_Paulo' }).slice(0, 19) : null,
        corpo: m.text || '',
        data: m.date || null,
        inReplyTo: m.inReplyTo,
        references: Array.isArray(m.references) ? m.references : m.references ? [m.references] : [],
        anexos: m.attachments || [],
        nomesAnexos: (m.attachments || []).filter((a) => a.contentDisposition !== 'inline').map((a) => a.filename || 'anexo'),
      };
      if (!email.messageId || lidas.has(email.messageId)) continue;
      const base = { messageId: email.messageId, remetente: email.remetente, assunto: email.assunto, recebidoEm: email.recebidoEm,
        corpo: email.corpo.slice(0, 100000), anexos: email.nomesAnexos.join(', ') || null };
      const envio = casarEnvio(email, pendentes, todosEnvios.filter((e) => idsAtivos.has(e.id)));
      if (!envio) {
        await gravarResposta({ ...base, envioId: null, extracao: null, status: 'sem_vinculo', erro: null });
        processadas.push({ assunto: email.assunto, remetente: email.remetente, status: 'sem_vinculo' });
        continue;
      }
      try {
        const itensPedidos = await db.all(
          `SELECT c.solicitacao_id, s.quantidade, i.descricao, i.unidade, v.codigo_no_fornecedor
           FROM compras_cotacoes c
           JOIN compras_solicitacoes s ON s.id = c.solicitacao_id
           JOIN compras_itens i ON i.id = s.item_id
           LEFT JOIN compras_item_fornecedor v ON v.item_id = i.id AND v.fornecedor_id = c.fornecedor_id
           WHERE c.envio_id = $1 ORDER BY c.solicitacao_id`,
          [envio.id]
        );
        const extracao = await extrairComIA({ clienteIA: obterIA(), envio, itensPedidos, email });
        if (!extracao.eh_resposta_de_cotacao) {
          await gravarResposta({ ...base, envioId: envio.id, extracao: JSON.stringify(extracao), status: 'nao_cotacao', erro: null });
          processadas.push({ assunto: email.assunto, remetente: email.remetente, codigo: envio.codigo, status: 'nao_cotacao' });
          continue;
        }
        const respostaId = await gravarResposta({ ...base, envioId: envio.id, extracao: JSON.stringify(extracao), status: 'processada', erro: null });
        const r = await aplicarExtracao({ envio, respostaId, recebidoEm: email.recebidoEm || agora('resposta-cotacao'), extracao });
        processadas.push({ assunto: email.assunto, remetente: email.remetente, codigo: envio.codigo, status: 'processada', ...r });
      } catch (e) {
        console.error(`Erro ao ler resposta da cotação ${envio.codigo}:`, e.message);
        await gravarResposta({ ...base, envioId: envio.id, extracao: null, status: 'erro', erro: e.message });
        processadas.push({ assunto: email.assunto, remetente: email.remetente, codigo: envio.codigo, status: 'erro', erro: e.message });
      }
    }
    await notificarRespostas(processadas);
    return { lidos: emails.length, processadas };
  };

  // Sino do app (e push no celular): avisa cada resposta lida com valores.
  const notificarRespostas = async (processadas) => {
    if (!criarNotificacao) return;
    for (const p of processadas.filter((x) => x.status === 'processada')) {
      const envio = await db.get(
        `SELECT f.razao_social, f.nome_fantasia FROM compras_cotacao_envios e
         JOIN compras_fornecedores f ON f.id = e.fornecedor_id WHERE e.codigo = $1`,
        [p.codigo]
      ).catch(() => null);
      const nome = envio ? envio.nome_fantasia || envio.razao_social : p.remetente;
      await criarNotificacao({
        tipo: 'compras_resposta',
        titulo: 'Resposta de cotação',
        mensagem: `${nome} respondeu a ${p.codigo}${p.itensGravados ? ` (${p.itensGravados} item(ns))` : ''}. Veja o comparativo.`,
        rota: '/compras/solicitacoes',
      }).catch(() => {});
    }
  };

  // Verificação automática: a cada N minutos (COMPRAS_VERIFICAR_MINUTOS, padrão 10; 0 desliga),
  // só se houver cotação esperando resposta. Usa a mesma trava do botão.
  const verificarEmSegundoPlano = async () => {
    if (verificando || !imapConfigurado || !obterIA()) return;
    verificando = true;
    try {
      const r = await verificar();
      const n = r.processadas.filter((p) => p.status === 'processada').length;
      if (n) console.log(`Compras: ${n} resposta(s) de cotação lida(s) automaticamente.`);
    } catch (e) {
      console.error('Compras: verificação automática falhou:', e.message);
    } finally {
      verificando = false;
    }
  };
  const minutos = Number(process.env.COMPRAS_VERIFICAR_MINUTOS ?? 10);
  if (!clienteIA && Number.isFinite(minutos) && minutos > 0) {
    const timer = setInterval(verificarEmSegundoPlano, minutos * 60 * 1000);
    if (timer.unref) timer.unref();
  }

  app.post('/compras/respostas/verificar', async (req, res) => {
    if (!imapConfigurado) return res.status(503).json({ message: 'Caixa de e-mail de Compras não configurada (COMPRAS_EMAIL_USER/COMPRAS_EMAIL_PASS).' });
    if (!obterIA()) return res.status(503).json({ message: 'Chave da IA não configurada (ANTHROPIC_API_KEY no Render).' });
    if (verificando) return res.status(409).json({ message: 'Já existe uma verificação em andamento. Aguarde alguns segundos.' });
    verificando = true;
    try {
      res.json(await verificar());
    } catch (error) {
      if (error.status === 502) {
        console.error('IMAP Compras:', error.message);
        return res.status(502).json({ message: error.message });
      }
      erro500(res, 'Erro ao verificar respostas', error);
    } finally {
      verificando = false;
    }
  });

  app.get('/compras/respostas', async (req, res) => {
    try {
      const linhas = await db.all(
        `SELECT r.id, r.envio_id, r.remetente, r.assunto, r.recebido_em, r.anexos, r.status, r.erro, r.processado_em, e.codigo
         FROM compras_respostas r LEFT JOIN compras_cotacao_envios e ON e.id = r.envio_id
         ORDER BY r.id DESC LIMIT 50`
      );
      res.json(linhas.map((r) => ({
        id: r.id, envioId: r.envio_id, codigo: r.codigo, remetente: r.remetente, assunto: r.assunto,
        recebidoEm: r.recebido_em, anexos: r.anexos, status: r.status, erro: r.erro, processadoEm: r.processado_em,
      })));
    } catch (error) {
      erro500(res, 'Erro ao listar respostas', error);
    }
  });

  app.get('/compras/respostas/:id', async (req, res) => {
    try {
      const r = await db.get('SELECT * FROM compras_respostas WHERE id = $1', [parseInt(req.params.id, 10)]);
      if (!r) return res.status(404).json({ message: 'Resposta não encontrada.' });
      res.json({ id: r.id, remetente: r.remetente, assunto: r.assunto, recebidoEm: r.recebido_em, corpo: r.corpo, anexos: r.anexos, status: r.status, erro: r.erro });
    } catch (error) {
      erro500(res, 'Erro ao abrir resposta', error);
    }
  });

  // Comparativo de uma solicitação: uma linha por fornecedor que recebeu a cotação.
  app.get('/compras/solicitacoes/:id/comparativo', async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const s = await db.get(
        `SELECT s.*, i.descricao, i.codigo, i.unidade, i.ultimo_preco FROM compras_solicitacoes s
         JOIN compras_itens i ON i.id = s.item_id WHERE s.id = $1`,
        [id]
      );
      if (!s) return res.status(404).json({ message: 'Solicitação não encontrada.' });
      const linhas = await db.all(
        `SELECT c.*, f.razao_social, f.nome_fantasia, f.email AS fornecedor_email,
                e.codigo, e.status AS envio_status, e.enviado_em, e.condicao_pagamento, e.frete, e.validade_proposta, e.observacoes_resposta
         FROM compras_cotacoes c
         JOIN compras_fornecedores f ON f.id = c.fornecedor_id
         JOIN compras_cotacao_envios e ON e.id = c.envio_id
         WHERE c.solicitacao_id = $1`,
        [id]
      );
      const qtd = Number(s.quantidade);
      const mapeadas = linhas.map((c) => {
        const preco = c.preco_unitario == null ? null : Number(c.preco_unitario);
        const precoFinal = calcularPrecoFinal(c);
        return {
          cotacaoId: c.id,
          fornecedorId: c.fornecedor_id,
          fornecedor: c.nome_fantasia || c.razao_social,
          email: c.fornecedor_email,
          codigo: c.codigo,
          envioStatus: c.envio_status,
          enviadoEm: c.enviado_em,
          respondidoEm: c.respondido_em,
          respostaId: c.resposta_id,
          precoUnitario: preco,
          precoFinalUnitario: precoFinal,
          total: precoFinal == null ? null : Math.round(precoFinal * qtd * 100) / 100,
          ipiPercentual: c.ipi_percentual == null ? null : Number(c.ipi_percentual),
          ipiIncluso: c.ipi_incluso,
          icmsStPercentual: c.icms_st_percentual == null ? null : Number(c.icms_st_percentual),
          icmsStValorUnitario: c.icms_st_valor_unitario == null ? null : Number(c.icms_st_valor_unitario),
          icmsStIncluso: c.icms_st_incluso,
          aprovada: !!c.aprovada,
          aprovadaEm: c.aprovada_em,
          aprovadaPor: c.aprovada_por,
          pedidoCodigo: c.pedido_codigo,
          pedidoStatus: c.pedido_status,
          pedidoEnviadoEm: c.pedido_enviado_em,
          pedidoErro: c.pedido_erro,
          precoCotado: c.preco_cotado == null ? null : Number(c.preco_cotado),
          unidadeCotada: c.unidade_cotada,
          prazoEntregaDias: c.prazo_entrega_dias,
          disponivel: c.disponivel,
          observacao: c.observacao,
          editadoManualmente: !!c.editado_manualmente,
          condicaoPagamento: c.condicao_pagamento,
          frete: c.frete,
          validadeProposta: c.validade_proposta,
          observacoesGerais: c.observacoes_resposta,
        };
      });
      // Ordem: quem tem preço primeiro (do menor pro maior), depois quem não respondeu.
      // Compara pelo preço final (com o imposto por fora somado), não pelo preço "seco".
      mapeadas.sort((a, b) => (a.precoFinalUnitario ?? Infinity) - (b.precoFinalUnitario ?? Infinity) || a.fornecedor.localeCompare(b.fornecedor, 'pt-BR'));
      const comPreco = mapeadas.filter((m) => m.precoFinalUnitario != null && m.disponivel !== false);
      const comPrazo = mapeadas.filter((m) => m.prazoEntregaDias != null && m.disponivel !== false);
      res.json({
        solicitacao: {
          id: s.id, referencia: referenciaSolicitacao(s.id), status: s.status, itemDescricao: s.descricao, itemCodigo: s.codigo,
          unidade: s.unidade, quantidade: qtd, dataNecessidade: s.data_necessidade,
          ultimoPreco: s.ultimo_preco == null ? null : Number(s.ultimo_preco),
        },
        linhas: mapeadas,
        melhorPreco: comPreco.length ? comPreco.reduce((a, b) => (b.precoFinalUnitario < a.precoFinalUnitario ? b : a)).cotacaoId : null,
        melhorPrazo: comPrazo.length ? comPrazo.reduce((a, b) => (b.prazoEntregaDias < a.prazoEntregaDias ? b : a)).cotacaoId : null,
      });
    } catch (error) {
      erro500(res, 'Erro ao montar comparativo', error);
    }
  });

  const buscarDadosPedido = (cotacaoId) =>
    db.get(
      `SELECT c.*, s.quantidade, s.data_necessidade, i.descricao, i.especificacao, i.unidade,
              f.razao_social, f.nome_fantasia, f.contato, f.transportadora, f.email AS fornecedor_email,
              f.cnpj, f.telefone, f.cidade, f.uf,
              v.codigo_no_fornecedor, e.codigo AS codigo_envio, e.condicao_pagamento, e.frete
       FROM compras_cotacoes c
       JOIN compras_solicitacoes s ON s.id = c.solicitacao_id
       JOIN compras_itens i ON i.id = s.item_id
       JOIN compras_fornecedores f ON f.id = c.fornecedor_id
       JOIN compras_cotacao_envios e ON e.id = c.envio_id
       LEFT JOIN compras_item_fornecedor v ON v.item_id = i.id AND v.fornecedor_id = c.fornecedor_id
       WHERE c.id = $1`,
      [cotacaoId]
    );

  // Manda o e-mail do pedido e grava o resultado na cotação. Nunca lança: devolve {status, erro}.
  const enviarPedido = async (cotacaoId) => {
    const d = await buscarDadosPedido(cotacaoId);
    const { codigo, assunto, corpo } = montarEmailPedido(d);
    let status = 'enviado', erro = null, messageId = null;
    const emissao = agora('pedido-pdf');
    if (!transporter || !emailRemetente) {
      status = 'erro';
      erro = 'E-mail de compras não configurado.';
    } else if (!d.fornecedor_email) {
      status = 'erro';
      erro = 'Fornecedor sem e-mail cadastrado.';
    } else {
      try {
        const info = await transporter.sendMail({
          from: `"Compras ${nomeEmpresa()}" <${emailRemetente}>`,
          replyTo: emailRemetente,
          to: d.fornecedor_email,
          subject: assunto,
          text: corpo,
          attachments: [{ filename: `Pedido de Compra ${codigo}.pdf`, content: await gerarPedidoPdf(d, { codigo, emissao }), contentType: 'application/pdf' }],
          headers: { 'X-Pedido-Compra': codigo },
        });
        messageId = info?.messageId || null;
      } catch (e) {
        status = 'erro';
        erro = e.message;
        console.error(`Erro ao enviar pedido ${codigo}:`, e.message);
      }
    }
    await db.run(
      `UPDATE compras_cotacoes SET pedido_codigo = $1, pedido_status = $2, pedido_enviado_em = $3, pedido_message_id = $4, pedido_erro = $5
       WHERE id = $6`,
      [codigo, status, status === 'enviado' ? agora('enviar-pedido') : null, messageId, erro, cotacaoId]
    );
    return { codigo, status, erro, email: d.fornecedor_email };
  };

  app.get('/compras/cotacoes/:id/pedido/previa', async (req, res) => {
    try {
      const d = await buscarDadosPedido(parseInt(req.params.id, 10));
      if (!d) return res.status(404).json({ message: 'Cotação não encontrada.' });
      res.json({ ...montarEmailPedido(d), para: d.fornecedor_email, remetente: emailRemetente || null });
    } catch (error) {
      erro500(res, 'Erro ao montar pedido', error);
    }
  });

  // O PDF do pedido (o mesmo que vai anexado no e-mail), pra conferir antes de aprovar.
  app.get('/compras/cotacoes/:id/pedido/pdf', async (req, res) => {
    try {
      const d = await buscarDadosPedido(parseInt(req.params.id, 10));
      if (!d) return res.status(404).json({ message: 'Cotação não encontrada.' });
      const codigo = codigoPedido(d.id);
      const pdf = await gerarPedidoPdf(d, { codigo, emissao: d.pedido_enviado_em || agora('pedido-pdf') });
      res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="Pedido de Compra ${codigo}.pdf"` });
      res.send(pdf);
    } catch (error) {
      erro500(res, 'Erro ao gerar o PDF do pedido', error);
    }
  });

  // Reenvio (ex.: o envio falhou na hora de aprovar).
  app.post('/compras/cotacoes/:id/pedido/enviar', async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const cot = await db.get('SELECT aprovada FROM compras_cotacoes WHERE id = $1', [id]);
      if (!cot || !cot.aprovada) return res.status(409).json({ message: 'Só dá pra enviar pedido de uma cotação aprovada.' });
      res.json(await enviarPedido(id));
    } catch (error) {
      erro500(res, 'Erro ao enviar pedido', error);
    }
  });

  // Aprovar a cotação de um fornecedor = escolher de quem comprar. A solicitação vira "comprada"
  // e as outras cotações dela deixam de ser a escolhida. Dá pra desfazer (rota abaixo).
  app.post('/compras/cotacoes/:id/aprovar', async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const cot = await db.get('SELECT * FROM compras_cotacoes WHERE id = $1', [id]);
      if (!cot) return res.status(404).json({ message: 'Cotação não encontrada.' });
      const s = await db.get('SELECT id, status FROM compras_solicitacoes WHERE id = $1', [cot.solicitacao_id]);
      if (!['em_cotacao', 'cotada'].includes(s.status)) {
        return res.status(409).json({ message: s.status === 'comprada' ? 'Essa solicitação já tem um fornecedor aprovado. Desfaça a aprovação antes de escolher outro.' : 'Essa solicitação não está mais aberta.' });
      }
      if (cot.preco_unitario == null || cot.disponivel === false) {
        return res.status(400).json({ message: 'Essa cotação não tem preço. Lance o preço pelo lápis antes de aprovar.' });
      }
      const quem = String(req.body?.aprovadoPor || '').trim().slice(0, 120) || null;
      const quando = agora('aprovar-cotacao');
      const outras = await db.all('SELECT id FROM compras_cotacoes WHERE solicitacao_id = $1 AND aprovada = true AND id <> $2', [cot.solicitacao_id, id]);
      for (const o of outras) await removerPrecoAprovado(db, o.id);
      await db.run('UPDATE compras_cotacoes SET aprovada = false, aprovada_em = NULL, aprovada_por = NULL WHERE solicitacao_id = $1', [cot.solicitacao_id]);
      await db.run('UPDATE compras_cotacoes SET aprovada = true, aprovada_em = $1, aprovada_por = $2 WHERE id = $3', [quando, quem, id]);
      await db.run("UPDATE compras_solicitacoes SET status = 'comprada', atualizado_em = $1 WHERE id = $2", [quando, cot.solicitacao_id]);
      await registrarPrecoAprovado(db, id);
      // A aprovação vale mesmo se o e-mail falhar; aí a tela oferece "Reenviar pedido".
      const pedido = req.body?.enviarPedido ? await enviarPedido(id) : null;
      res.json({ ok: true, pedido });
    } catch (error) {
      erro500(res, 'Erro ao aprovar cotação', error);
    }
  });

  app.post('/compras/cotacoes/:id/desfazer-aprovacao', async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const cot = await db.get('SELECT * FROM compras_cotacoes WHERE id = $1', [id]);
      if (!cot || !cot.aprovada) return res.status(404).json({ message: 'Essa cotação não está aprovada.' });
      const sol = await db.get('SELECT status FROM compras_solicitacoes WHERE id = $1', [cot.solicitacao_id]);
      if (sol?.status === 'recebida') return res.status(409).json({ message: 'Essa compra já foi recebida. Desfaça o recebimento antes de desfazer a aprovação.' });
      await db.run(
        `UPDATE compras_cotacoes SET aprovada = false, aprovada_em = NULL, aprovada_por = NULL,
           pedido_codigo = NULL, pedido_status = NULL, pedido_enviado_em = NULL, pedido_message_id = NULL, pedido_erro = NULL
         WHERE id = $1`,
        [id]
      );
      await db.run("UPDATE compras_solicitacoes SET status = 'cotada', atualizado_em = $1 WHERE id = $2 AND status = 'comprada'", [agora('desfazer-aprovacao'), cot.solicitacao_id]);
      await removerPrecoAprovado(db, id);
      res.json({ ok: true });
    } catch (error) {
      erro500(res, 'Erro ao desfazer aprovação', error);
    }
  });

  // Correção manual (a IA pode errar, ou o fornecedor respondeu por telefone/WhatsApp).
  app.put('/compras/cotacoes/:id', async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const cot = await db.get('SELECT * FROM compras_cotacoes WHERE id = $1', [id]);
      if (!cot) return res.status(404).json({ message: 'Cotação não encontrada.' });
      const numero = (v) => (v === '' || v == null ? null : Number(String(v).replace(',', '.')));
      const preco = numero(req.body?.precoUnitario);
      const prazo = numero(req.body?.prazoEntregaDias);
      if (preco != null && (!Number.isFinite(preco) || preco < 0)) return res.status(400).json({ message: 'Preço inválido.' });
      if (prazo != null && (!Number.isInteger(prazo) || prazo < 0)) return res.status(400).json({ message: 'Prazo deve ser um número inteiro de dias.' });
      const ipi = numero(req.body?.ipiPercentual);
      const stPerc = numero(req.body?.icmsStPercentual);
      const stValor = numero(req.body?.icmsStValorUnitario);
      for (const [v, nome] of [[ipi, 'IPI'], [stPerc, 'ICMS-ST (%)'], [stValor, 'ICMS-ST (R$)']]) {
        if (v != null && (!Number.isFinite(v) || v < 0)) return res.status(400).json({ message: `${nome} inválido.` });
      }
      const simNao = (v) => (typeof v === 'boolean' ? v : null);
      const disponivel = req.body?.disponivel !== false;
      const observacao = String(req.body?.observacao ?? '').trim() || null;
      await db.run(
        `UPDATE compras_cotacoes SET preco_unitario = $1, prazo_entrega_dias = $2, disponivel = $3, observacao = $4,
           editado_manualmente = true, respondido_em = COALESCE(respondido_em, $5),
           ipi_percentual = $6, ipi_incluso = $7, icms_st_percentual = $8, icms_st_valor_unitario = $9, icms_st_incluso = $10,
           preco_cotado = NULL, unidade_cotada = NULL
         WHERE id = $11`,
        [preco, prazo, disponivel, observacao, agora('editar-cotacao'), ipi, ipi == null ? null : simNao(req.body?.ipiIncluso) ?? false,
          stPerc, stValor, stPerc == null && stValor == null ? null : simNao(req.body?.icmsStIncluso) ?? false, id]
      );
      if (preco != null) {
        await db.run(
          "UPDATE compras_solicitacoes SET status = 'cotada', atualizado_em = $1 WHERE id = $2 AND status IN ('aguardando_cotacao', 'em_cotacao')",
          [agora('editar-cotacao'), cot.solicitacao_id]
        );
      }
      res.json({ ok: true });
    } catch (error) {
      erro500(res, 'Erro ao salvar cotação', error);
    }
  });
};

module.exports = { registrarRespostas, inicializarTabelasRespostas, SCHEMA_EXTRACAO, idDaReferencia, montarAnexosParaIA, calcularPrecoFinal, montarEmailPedido };

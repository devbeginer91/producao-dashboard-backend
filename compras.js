// Módulo de Compras — etapa 1: cadastros de itens e fornecedores (+ vínculo item↔fornecedor).
// Fica num arquivo separado do server.js pra o módulo crescer (importação de XML, solicitações,
// cotações) sem inchar ainda mais o servidor. O server.js só chama registrarCompras(app, deps).
//
// Os campos seguem o que vem numa NF-e (CNPJ, razão social, código/descrição/NCM/unidade do
// produto), pra que a etapa de importação de XML consiga preencher esses cadastros direto.
//
// Chaves pra importação de XML não duplicar cadastro:
// - fornecedor: CNPJ (único);
// - item: CNPJ do fornecedor + código do produto NA NOTA daquele fornecedor
//   (compras_item_fornecedor.codigo_no_fornecedor, único por fornecedor).
// O NCM NÃO é único: é uma classificação fiscal genérica (vários terminais diferentes têm o
// mesmo NCM). Fica indexado pra busca e pra sugerir itens parecidos na importação.
//
// Colunas em snake_case: o Postgres devolve nomes sem aspas em minúsculas, então camelCase no
// SQL vira "razaosocial" no resultado. Com snake_case o mapeamento pra camelCase fica explícito.

const multer = require('multer');
const nodemailer = require('nodemailer');
const { lerNotaFiscal, pontuarSemelhanca, sugerirCategoria } = require('./comprasXml');
const { registrarRespostas, inicializarTabelasRespostas } = require('./comprasRespostas');

const somenteDigitos = (valor) => String(valor || '').replace(/\D/g, '');
const textoOuNulo = (valor) => {
  const t = String(valor ?? '').trim();
  return t === '' ? null : t;
};

const mapearFornecedor = (f) => ({
  id: f.id,
  cnpj: f.cnpj,
  razaoSocial: f.razao_social,
  nomeFantasia: f.nome_fantasia,
  email: f.email,
  telefone: f.telefone,
  contato: f.contato,
  cidade: f.cidade,
  uf: f.uf,
  condicaoPagamento: f.condicao_pagamento,
  prazoMedioEntrega: f.prazo_medio_entrega,
  observacoes: f.observacoes,
  transportadora: f.transportadora || null,
  ativo: f.ativo,
  criadoEm: f.criado_em,
  atualizadoEm: f.atualizado_em,
});

const mapearItem = (i) => ({
  id: i.id,
  codigo: i.codigo,
  descricao: i.descricao,
  especificacao: i.especificacao,
  unidade: i.unidade,
  ncm: i.ncm,
  categoria: i.categoria,
  ean: i.ean || null,
  ultimoPreco: i.ultimo_preco == null ? null : Number(i.ultimo_preco),
  dataUltimaCompra: i.data_ultima_compra,
  ativo: i.ativo,
  criadoEm: i.criado_em,
  atualizadoEm: i.atualizado_em,
});

const inicializarTabelasCompras = async (db) => {
  await db.run(`
    CREATE TABLE IF NOT EXISTS compras_fornecedores (
      id SERIAL PRIMARY KEY,
      cnpj TEXT,
      razao_social TEXT NOT NULL,
      nome_fantasia TEXT,
      email TEXT,
      telefone TEXT,
      contato TEXT,
      cidade TEXT,
      uf TEXT,
      condicao_pagamento TEXT,
      prazo_medio_entrega INTEGER,
      observacoes TEXT,
      ativo BOOLEAN NOT NULL DEFAULT true,
      criado_em TEXT NOT NULL,
      atualizado_em TEXT NOT NULL
    )
  `);
  // CNPJ único quando informado (só dígitos). Fornecedor sem CNPJ continua permitido.
  await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS compras_fornecedores_cnpj_uk ON compras_fornecedores (cnpj) WHERE cnpj IS NOT NULL`);
  // Empresa de frete (transportadora) que o fornecedor usa pra entregar — vai no pedido de compra.
  await db.run(`ALTER TABLE compras_fornecedores ADD COLUMN IF NOT EXISTS transportadora TEXT`);

  await db.run(`
    CREATE TABLE IF NOT EXISTS compras_itens (
      id SERIAL PRIMARY KEY,
      codigo TEXT,
      descricao TEXT NOT NULL,
      especificacao TEXT,
      unidade TEXT,
      ncm TEXT,
      categoria TEXT,
      -- preenchidos pela importação de XML (etapa 2), não editáveis na tela
      ultimo_preco NUMERIC(14, 4),
      data_ultima_compra TEXT,
      ativo BOOLEAN NOT NULL DEFAULT true,
      criado_em TEXT NOT NULL,
      atualizado_em TEXT NOT NULL
    )
  `);
  await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS compras_itens_codigo_uk ON compras_itens (LOWER(codigo)) WHERE codigo IS NOT NULL`);
  await db.run(`CREATE INDEX IF NOT EXISTS compras_itens_ncm_idx ON compras_itens (ncm)`);
  // Código de barras (GTIN/EAN) da nota: é do FABRICANTE, igual em qualquer fornecedor — serve
  // pra reconhecer o mesmo item vindo de outro fornecedor com outra descrição e outro código.
  await db.run(`ALTER TABLE compras_itens ADD COLUMN IF NOT EXISTS ean TEXT`);
  // Itens sem categoria (importados antes da categoria automática) ganham a sugerida pela descrição.
  const semCategoria = await db.all('SELECT id, descricao FROM compras_itens WHERE categoria IS NULL');
  for (const i of semCategoria) {
    await db.run('UPDATE compras_itens SET categoria = $1 WHERE id = $2 AND categoria IS NULL', [sugerirCategoria(i.descricao), i.id]);
  }

  // Quais fornecedores fornecem cada item — é a lista que a etapa de cotação vai usar pra
  // saber pra quem mandar e-mail. codigo_no_fornecedor = código do produto na nota daquele
  // fornecedor (cada um usa o seu), usado depois pra casar item ao importar XML.
  await db.run(`
    CREATE TABLE IF NOT EXISTS compras_item_fornecedor (
      id SERIAL PRIMARY KEY,
      item_id INTEGER NOT NULL REFERENCES compras_itens(id) ON DELETE CASCADE,
      fornecedor_id INTEGER NOT NULL REFERENCES compras_fornecedores(id) ON DELETE CASCADE,
      codigo_no_fornecedor TEXT,
      criado_em TEXT NOT NULL,
      UNIQUE (item_id, fornecedor_id)
    )
  `);
  // Um código de produto do fornecedor aponta pra um item só — é a chave da importação de XML.
  await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS compras_item_fornecedor_codigo_uk
    ON compras_item_fornecedor (fornecedor_id, LOWER(codigo_no_fornecedor)) WHERE codigo_no_fornecedor IS NOT NULL`);

  // ---- Etapa 2: importação de XML ----
  // Uma linha por NF-e importada. A chave de acesso é única: importar a mesma nota de novo
  // é recusado, pra não duplicar histórico de preço.
  await db.run(`
    CREATE TABLE IF NOT EXISTS compras_notas (
      id SERIAL PRIMARY KEY,
      chave TEXT NOT NULL UNIQUE,
      numero TEXT,
      serie TEXT,
      data_emissao TEXT,
      fornecedor_id INTEGER REFERENCES compras_fornecedores(id),
      valor_total NUMERIC(14, 2),
      nome_arquivo TEXT,
      xml TEXT,
      importado_em TEXT NOT NULL
    )
  `);
  // Histórico de preço: uma linha por produto de cada nota importada.
  await db.run(`
    CREATE TABLE IF NOT EXISTS compras_historico_precos (
      id SERIAL PRIMARY KEY,
      item_id INTEGER NOT NULL REFERENCES compras_itens(id) ON DELETE CASCADE,
      fornecedor_id INTEGER REFERENCES compras_fornecedores(id),
      nota_id INTEGER REFERENCES compras_notas(id) ON DELETE CASCADE,
      codigo_no_fornecedor TEXT,
      descricao_na_nota TEXT,
      unidade TEXT,
      quantidade NUMERIC(14, 4),
      valor_unitario NUMERIC(14, 6),
      valor_total NUMERIC(14, 2),
      data_compra TEXT
    )
  `);
  await db.run(`CREATE INDEX IF NOT EXISTS compras_historico_item_idx ON compras_historico_precos (item_id, data_compra)`);

  // ---- Etapa 3: solicitações de compra (um item por solicitação) ----
  // status: aguardando_cotacao -> (etapa 4) em_cotacao -> (etapa 5) cotada -> comprada -> recebida; ou cancelada.
  await db.run(`
    CREATE TABLE IF NOT EXISTS compras_solicitacoes (
      id SERIAL PRIMARY KEY,
      item_id INTEGER NOT NULL REFERENCES compras_itens(id),
      quantidade NUMERIC(14, 4) NOT NULL,
      data_necessidade TEXT NOT NULL,
      observacoes TEXT,
      status TEXT NOT NULL DEFAULT 'aguardando_cotacao',
      solicitante TEXT,
      criado_em TEXT NOT NULL,
      atualizado_em TEXT NOT NULL
    )
  `);
  await db.run(`CREATE INDEX IF NOT EXISTS compras_solicitacoes_status_idx ON compras_solicitacoes (status)`);
  // Recebimento: depois de comprada, a solicitação fica "aguardando recebimento" até alguém
  // clicar em Recebido (status recebida).
  await db.run(`ALTER TABLE compras_solicitacoes ADD COLUMN IF NOT EXISTS recebida_em TEXT`);
  await db.run(`ALTER TABLE compras_solicitacoes ADD COLUMN IF NOT EXISTS recebida_por TEXT`);

  // ---- Etapa 4: cotações por e-mail ----
  // Um ENVIO = um e-mail pra um fornecedor, que pode cobrir VÁRIAS solicitações (ex.: 3 cabos
  // pro mesmo fornecedor de cabos vão num e-mail só). O código do envio vai no assunto
  // ([COT-000045]) e o Message-ID fica guardado: são as duas formas de a etapa 5 casar a
  // resposta com o envio certo. Dentro do e-mail, cada item tem a referência da solicitação
  // (S000123), pra IA saber de qual item é cada preço.
  await db.run(`
    CREATE TABLE IF NOT EXISTS compras_cotacao_envios (
      id SERIAL PRIMARY KEY,
      codigo TEXT UNIQUE,
      fornecedor_id INTEGER NOT NULL REFERENCES compras_fornecedores(id),
      email_destino TEXT NOT NULL,
      assunto TEXT,
      corpo TEXT,
      message_id TEXT,
      status TEXT NOT NULL,
      erro TEXT,
      enviado_em TEXT NOT NULL
    )
  `);
  // Uma linha por solicitação + fornecedor: diz em qual envio aquele item foi cotado com
  // aquele fornecedor. A etapa 5 grava aqui o preço/prazo respondido pra cada item.
  await db.run(`
    CREATE TABLE IF NOT EXISTS compras_cotacoes (
      id SERIAL PRIMARY KEY,
      solicitacao_id INTEGER NOT NULL REFERENCES compras_solicitacoes(id),
      fornecedor_id INTEGER NOT NULL REFERENCES compras_fornecedores(id),
      envio_id INTEGER NOT NULL REFERENCES compras_cotacao_envios(id),
      UNIQUE (solicitacao_id, fornecedor_id)
    )
  `);
};

// Conta de e-mail própria de Compras (ex.: Zoho, domínio da empresa). Se COMPRAS_EMAIL_USER e
// COMPRAS_EMAIL_PASS existirem no ambiente, as cotações saem por ela; senão usa a conta geral do app.
// Contas Zoho com domínio próprio usam smtppro.zoho.com; contas @zoho.com usam smtp.zoho.com.
const contaEmailCompras = (padrao) => {
  const user = process.env.COMPRAS_EMAIL_USER;
  const pass = process.env.COMPRAS_EMAIL_PASS;
  if (!user || !pass) return padrao;
  const porta = Number(process.env.COMPRAS_SMTP_PORT) || 465;
  return {
    transporter: nodemailer.createTransport({
      host: process.env.COMPRAS_SMTP_HOST || 'smtppro.zoho.com',
      port: porta,
      secure: porta === 465,
      auth: { user, pass },
    }),
    emailRemetente: user,
  };
};

// Leitura das respostas (etapa 5): IMAP da mesma conta de Compras. Zoho com domínio próprio = imappro.zoho.com.
const contaImapCompras = () => ({
  host: process.env.COMPRAS_IMAP_HOST || 'imappro.zoho.com',
  port: Number(process.env.COMPRAS_IMAP_PORT) || 993,
  user: process.env.COMPRAS_EMAIL_USER,
  pass: process.env.COMPRAS_EMAIL_PASS,
});

const registrarCompras = (app, { db, pool, formatDateToLocalISO, criarClienteImap, clienteIA, criarNotificacao, ...contaPadrao }) => {
  const { transporter, emailRemetente } = contaEmailCompras(contaPadrao);
  inicializarTabelasCompras(db)
    .then(() => inicializarTabelasRespostas(db))
    .catch((err) => console.error('Erro ao criar tabelas de compras:', err.message));

  const agora = (ctx) => formatDateToLocalISO(new Date(), ctx);
  const erro500 = (res, msg, error) => {
    console.error(`${msg}:`, error.message);
    res.status(500).json({ message: msg, error: error.message });
  };

  // ---------- Fornecedores ----------

  const validarFornecedor = (body) => {
    const razaoSocial = textoOuNulo(body.razaoSocial);
    if (!razaoSocial) return { erro: 'Razão social é obrigatória.' };
    const cnpj = somenteDigitos(body.cnpj) || null;
    if (cnpj && cnpj.length !== 14 && cnpj.length !== 11) {
      return { erro: 'CNPJ deve ter 14 dígitos (ou CPF com 11).' };
    }
    // Um ou mais e-mails (separados por vírgula, ponto e vírgula ou espaço): a cotação e o pedido
    // vão pra todos. Guardado como "a@x.com, b@x.com".
    const emails = String(body.email || '').split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
    const emailInvalido = emails.find((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
    if (emailInvalido) return { erro: `E-mail inválido: ${emailInvalido}` };
    const uf = textoOuNulo(body.uf);
    const prazoTexto = textoOuNulo(body.prazoMedioEntrega);
    const prazo = prazoTexto === null ? null : parseInt(prazoTexto, 10);
    if (prazoTexto !== null && (Number.isNaN(prazo) || prazo < 0)) {
      return { erro: 'Prazo médio de entrega deve ser um número de dias.' };
    }
    return {
      valores: [
        cnpj,
        razaoSocial,
        textoOuNulo(body.nomeFantasia),
        emails.length ? [...new Set(emails)].join(', ') : null,
        textoOuNulo(body.telefone),
        textoOuNulo(body.contato),
        textoOuNulo(body.cidade),
        uf ? uf.toUpperCase().slice(0, 2) : null,
        textoOuNulo(body.condicaoPagamento),
        prazo,
        textoOuNulo(body.observacoes),
        textoOuNulo(body.transportadora),
      ],
      cnpj,
    };
  };

  const cnpjEmUso = async (cnpj, ignorarId = null) => {
    if (!cnpj) return null;
    return db.get(
      'SELECT id, razao_social FROM compras_fornecedores WHERE cnpj = $1 AND ($2::int IS NULL OR id <> $2)',
      [cnpj, ignorarId]
    );
  };

  app.get('/compras/fornecedores', async (req, res) => {
    try {
      const linhas = await db.all(
        'SELECT * FROM compras_fornecedores ORDER BY ativo DESC, COALESCE(nome_fantasia, razao_social)'
      );
      const contagens = await db.all(
        'SELECT fornecedor_id, COUNT(*) AS qtd FROM compras_item_fornecedor GROUP BY fornecedor_id'
      );
      const qtdPorFornecedor = new Map(contagens.map((c) => [c.fornecedor_id, Number(c.qtd)]));
      res.json(linhas.map((f) => ({ ...mapearFornecedor(f), qtdItens: qtdPorFornecedor.get(f.id) || 0 })));
    } catch (error) {
      erro500(res, 'Erro ao listar fornecedores', error);
    }
  });

  app.get('/compras/fornecedores/:id', async (req, res) => {
    const id = parseInt(req.params.id);
    try {
      const f = await db.get('SELECT * FROM compras_fornecedores WHERE id = $1', [id]);
      if (!f) return res.status(404).json({ message: 'Fornecedor não encontrado' });
      const itens = await db.all(
        `SELECT i.id, i.codigo, i.descricao, i.unidade, i.ativo, v.codigo_no_fornecedor
         FROM compras_item_fornecedor v JOIN compras_itens i ON i.id = v.item_id
         WHERE v.fornecedor_id = $1 ORDER BY i.descricao`,
        [id]
      );
      res.json({
        ...mapearFornecedor(f),
        itens: itens.map((i) => ({
          id: i.id, codigo: i.codigo, descricao: i.descricao, unidade: i.unidade, ativo: i.ativo,
          codigoNoFornecedor: i.codigo_no_fornecedor,
        })),
      });
    } catch (error) {
      erro500(res, 'Erro ao buscar fornecedor', error);
    }
  });

  app.post('/compras/fornecedores', async (req, res) => {
    const { erro, valores, cnpj } = validarFornecedor(req.body || {});
    if (erro) return res.status(400).json({ message: erro });
    try {
      const existente = await cnpjEmUso(cnpj);
      if (existente) {
        return res.status(409).json({ message: `Já existe um fornecedor com esse CNPJ (${existente.razao_social}).`, id: existente.id });
      }
      const t = agora('criar-fornecedor');
      const row = await db.get(
        `INSERT INTO compras_fornecedores (cnpj, razao_social, nome_fantasia, email, telefone, contato, cidade, uf,
           condicao_pagamento, prazo_medio_entrega, observacoes, transportadora, criado_em, atualizado_em)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13) RETURNING *`,
        [...valores, t]
      );
      res.status(201).json(mapearFornecedor(row));
    } catch (error) {
      erro500(res, 'Erro ao cadastrar fornecedor', error);
    }
  });

  app.put('/compras/fornecedores/:id', async (req, res) => {
    const id = parseInt(req.params.id);
    const { erro, valores, cnpj } = validarFornecedor(req.body || {});
    if (erro) return res.status(400).json({ message: erro });
    try {
      const existente = await cnpjEmUso(cnpj, id);
      if (existente) {
        return res.status(409).json({ message: `Já existe outro fornecedor com esse CNPJ (${existente.razao_social}).`, id: existente.id });
      }
      const ativo = req.body.ativo === undefined ? true : Boolean(req.body.ativo);
      const row = await db.get(
        `UPDATE compras_fornecedores SET cnpj = $1, razao_social = $2, nome_fantasia = $3, email = $4, telefone = $5,
           contato = $6, cidade = $7, uf = $8, condicao_pagamento = $9, prazo_medio_entrega = $10,
           observacoes = $11, transportadora = $12, ativo = $13, atualizado_em = $14
         WHERE id = $15 RETURNING *`,
        [...valores, ativo, agora('editar-fornecedor'), id]
      );
      if (!row) return res.status(404).json({ message: 'Fornecedor não encontrado' });
      res.json(mapearFornecedor(row));
    } catch (error) {
      erro500(res, 'Erro ao editar fornecedor', error);
    }
  });

  // Excluir de vez só fornecedor sem histórico. Com cotação ou nota fiscal ligada, apagar quebraria
  // esses registros — aí a saída é marcar como inativo. Os vínculos com itens saem junto (CASCADE).
  app.delete('/compras/fornecedores/:id', async (req, res) => {
    const id = parseInt(req.params.id);
    try {
      const f = await db.get('SELECT id, razao_social, nome_fantasia FROM compras_fornecedores WHERE id = $1', [id]);
      if (!f) return res.status(404).json({ message: 'Fornecedor não encontrado' });
      const contar = async (sql) => Number((await db.get(sql, [id])).n);
      const cotacoes = await contar('SELECT COUNT(*) AS n FROM compras_cotacao_envios WHERE fornecedor_id = $1');
      const notas = await contar('SELECT COUNT(*) AS n FROM compras_notas WHERE fornecedor_id = $1');
      const precos = await contar('SELECT COUNT(*) AS n FROM compras_historico_precos WHERE fornecedor_id = $1');
      if (cotacoes || notas || precos) {
        const motivos = [cotacoes && `${cotacoes} cotação(ões) enviada(s)`, notas && `${notas} nota(s) fiscal(is) importada(s)`,
          !notas && precos && `${precos} preço(s) no histórico`].filter(Boolean).join(' e ');
        return res.status(409).json({ message: `Não dá pra excluir ${f.nome_fantasia || f.razao_social}: tem ${motivos}. Edite e desmarque "Ativo" para ele sumir da lista e não receber mais cotações.` });
      }
      await db.run('DELETE FROM compras_fornecedores WHERE id = $1', [id]);
      res.json({ ok: true });
    } catch (error) {
      erro500(res, 'Erro ao excluir fornecedor', error);
    }
  });

  // ---------- Itens ----------

  const validarItem = (body) => {
    const descricao = textoOuNulo(body.descricao);
    if (!descricao) return { erro: 'Descrição do item é obrigatória.' };
    const ncm = somenteDigitos(body.ncm) || null;
    if (ncm && ncm.length !== 8) return { erro: 'NCM deve ter 8 dígitos.' };
    return {
      valores: [
        textoOuNulo(body.codigo),
        descricao,
        textoOuNulo(body.especificacao),
        textoOuNulo(body.unidade),
        ncm,
        textoOuNulo(body.categoria),
      ],
      codigo: textoOuNulo(body.codigo),
    };
  };

  const codigoEmUso = async (codigo, ignorarId = null) => {
    if (!codigo) return null;
    return db.get(
      'SELECT id, descricao FROM compras_itens WHERE LOWER(codigo) = LOWER($1) AND ($2::int IS NULL OR id <> $2)',
      [codigo, ignorarId]
    );
  };

  app.get('/compras/itens', async (req, res) => {
    try {
      const linhas = await db.all('SELECT * FROM compras_itens ORDER BY ativo DESC, descricao');
      // Fornecedores de cada item com o código/referência do produto em cada um.
      const vinculos = await db.all(
        `SELECT v.item_id, v.codigo_no_fornecedor, f.nome_fantasia, f.razao_social
         FROM compras_item_fornecedor v JOIN compras_fornecedores f ON f.id = v.fornecedor_id
         ORDER BY v.item_id, COALESCE(f.nome_fantasia, f.razao_social)`
      );
      const porItem = new Map();
      for (const v of vinculos) {
        if (!porItem.has(v.item_id)) porItem.set(v.item_id, []);
        porItem.get(v.item_id).push({ nome: v.nome_fantasia || v.razao_social, codigo: v.codigo_no_fornecedor });
      }
      res.json(linhas.map((i) => {
        const fornecedores = porItem.get(i.id) || [];
        return { ...mapearItem(i), qtdFornecedores: fornecedores.length, fornecedores };
      }));
    } catch (error) {
      erro500(res, 'Erro ao listar itens', error);
    }
  });

  app.get('/compras/itens/:id', async (req, res) => {
    const id = parseInt(req.params.id);
    try {
      const item = await db.get('SELECT * FROM compras_itens WHERE id = $1', [id]);
      if (!item) return res.status(404).json({ message: 'Item não encontrado' });
      const fornecedores = await db.all(
        `SELECT f.id, f.razao_social, f.nome_fantasia, f.cnpj, f.email, f.ativo, f.prazo_medio_entrega, f.condicao_pagamento, v.codigo_no_fornecedor
         FROM compras_item_fornecedor v JOIN compras_fornecedores f ON f.id = v.fornecedor_id
         WHERE v.item_id = $1 ORDER BY COALESCE(f.nome_fantasia, f.razao_social)`,
        [id]
      );
      const historico = await db.all(
        `SELECT h.data_compra, h.quantidade, h.unidade, h.valor_unitario, h.valor_total, h.descricao_na_nota, h.cotacao_id,
                n.numero AS nota_numero, f.razao_social, f.nome_fantasia
         FROM compras_historico_precos h
         LEFT JOIN compras_notas n ON n.id = h.nota_id
         LEFT JOIN compras_fornecedores f ON f.id = h.fornecedor_id
         WHERE h.item_id = $1
         ORDER BY h.data_compra DESC, h.id DESC
         LIMIT 50`,
        [id]
      );
      res.json({
        historicoPrecos: historico.map((h) => ({
          dataCompra: h.data_compra,
          quantidade: h.quantidade == null ? null : Number(h.quantidade),
          unidade: h.unidade,
          valorUnitario: h.valor_unitario == null ? null : Number(h.valor_unitario),
          valorTotal: h.valor_total == null ? null : Number(h.valor_total),
          descricaoNaNota: h.descricao_na_nota,
          notaNumero: h.nota_numero,
          pedidoCodigo: h.cotacao_id ? `PED-${String(h.cotacao_id).padStart(6, '0')}` : null,
          fornecedor: h.nome_fantasia || h.razao_social,
        })),
        ...mapearItem(item),
        fornecedores: fornecedores.map((f) => ({
          id: f.id, razaoSocial: f.razao_social, nomeFantasia: f.nome_fantasia, cnpj: f.cnpj,
          email: f.email, ativo: f.ativo, codigoNoFornecedor: f.codigo_no_fornecedor,
          prazoMedioEntrega: f.prazo_medio_entrega, condicaoPagamento: f.condicao_pagamento,
        })),
      });
    } catch (error) {
      erro500(res, 'Erro ao buscar item', error);
    }
  });

  app.post('/compras/itens', async (req, res) => {
    const { erro, valores, codigo } = validarItem(req.body || {});
    if (erro) return res.status(400).json({ message: erro });
    try {
      const existente = await codigoEmUso(codigo);
      if (existente) {
        return res.status(409).json({ message: `Já existe um item com esse código (${existente.descricao}).`, id: existente.id });
      }
      const t = agora('criar-item-compra');
      const row = await db.get(
        `INSERT INTO compras_itens (codigo, descricao, especificacao, unidade, ncm, categoria, criado_em, atualizado_em)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING *`,
        [...valores, t]
      );
      res.status(201).json(mapearItem(row));
    } catch (error) {
      erro500(res, 'Erro ao cadastrar item', error);
    }
  });

  app.put('/compras/itens/:id', async (req, res) => {
    const id = parseInt(req.params.id);
    const { erro, valores, codigo } = validarItem(req.body || {});
    if (erro) return res.status(400).json({ message: erro });
    try {
      const existente = await codigoEmUso(codigo, id);
      if (existente) {
        return res.status(409).json({ message: `Já existe outro item com esse código (${existente.descricao}).`, id: existente.id });
      }
      const ativo = req.body.ativo === undefined ? true : Boolean(req.body.ativo);
      const row = await db.get(
        `UPDATE compras_itens SET codigo = $1, descricao = $2, especificacao = $3, unidade = $4, ncm = $5,
           categoria = $6, ativo = $7, atualizado_em = $8
         WHERE id = $9 RETURNING *`,
        [...valores, ativo, agora('editar-item-compra'), id]
      );
      if (!row) return res.status(404).json({ message: 'Item não encontrado' });
      res.json(mapearItem(row));
    } catch (error) {
      erro500(res, 'Erro ao editar item', error);
    }
  });

  // Item com solicitação de compra não sai (a solicitação aponta pra ele) — aí é inativar.
  // Sem solicitação, sai junto com os vínculos de fornecedor e o histórico de preço (CASCADE).
  app.delete('/compras/itens/:id', async (req, res) => {
    const id = parseInt(req.params.id);
    try {
      const item = await db.get('SELECT id, descricao FROM compras_itens WHERE id = $1', [id]);
      if (!item) return res.status(404).json({ message: 'Item não encontrado' });
      const solicitacoes = Number((await db.get('SELECT COUNT(*) AS n FROM compras_solicitacoes WHERE item_id = $1', [id])).n);
      if (solicitacoes) {
        return res.status(409).json({ message: `Não dá pra excluir ${item.descricao}: tem ${solicitacoes} solicitação(ões) de compra. Desmarque "Ativo" para ele sair da lista.` });
      }
      await db.run('DELETE FROM compras_itens WHERE id = $1', [id]);
      res.json({ ok: true });
    } catch (error) {
      erro500(res, 'Erro ao excluir item', error);
    }
  });

  // ---------- Vínculo item ↔ fornecedor ----------

  app.post('/compras/itens/:id/fornecedores', async (req, res) => {
    const itemId = parseInt(req.params.id);
    const fornecedorId = parseInt(req.body?.fornecedorId);
    if (!fornecedorId) return res.status(400).json({ message: 'Escolha o fornecedor.' });
    try {
      const row = await db.get(
        `INSERT INTO compras_item_fornecedor (item_id, fornecedor_id, codigo_no_fornecedor, criado_em)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (item_id, fornecedor_id) DO UPDATE SET codigo_no_fornecedor = EXCLUDED.codigo_no_fornecedor
         RETURNING id`,
        [itemId, fornecedorId, textoOuNulo(req.body.codigoNoFornecedor), agora('vincular-fornecedor')]
      );
      res.status(201).json({ id: row.id });
    } catch (error) {
      if (error.code === '23503') return res.status(404).json({ message: 'Item ou fornecedor não encontrado' });
      if (error.code === '23505') {
        return res.status(409).json({ message: 'Esse código já está vinculado a outro item desse fornecedor.' });
      }
      erro500(res, 'Erro ao vincular fornecedor', error);
    }
  });

  app.delete('/compras/itens/:id/fornecedores/:fornecedorId', async (req, res) => {
    try {
      const resultado = await db.run(
        'DELETE FROM compras_item_fornecedor WHERE item_id = $1 AND fornecedor_id = $2',
        [parseInt(req.params.id), parseInt(req.params.fornecedorId)]
      );
      if (resultado.changes === 0) return res.status(404).json({ message: 'Vínculo não encontrado' });
      res.json({ ok: true });
    } catch (error) {
      erro500(res, 'Erro ao desvincular fornecedor', error);
    }
  });

  registrarImportacaoXml(app, { db, pool, agora, erro500 });
  registrarSolicitacoes(app, { db, agora, erro500 });
  registrarCotacoes(app, { db, agora, erro500, transporter, emailRemetente });
  registrarRespostas(app, { db, agora, erro500, contaImap: contaImapCompras(), criarClienteImap, clienteIA, transporter, emailRemetente, criarNotificacao });
};

// ---------- Etapa 2: importação de XML de NF-e de compra ----------
//
// Duas fases, as duas recebem os MESMOS arquivos (multipart, campo "arquivos"):
//  1. POST /compras/xml/analisar: lê as notas e devolve, sem gravar nada, como cada uma seria
//     importada — fornecedor novo ou existente (pelo CNPJ), nota já importada (pela chave), e
//     pra cada produto: item já reconhecido (CNPJ + código do produto no fornecedor) ou
//     sugestões de itens parecidos (mesmo NCM / descrição).
//  2. POST /compras/xml/importar: recebe os arquivos de novo + o campo "decisoes" (JSON) com o
//     que a pessoa escolheu pra cada produto, e grava tudo numa transação por nota.
// Os arquivos são reenviados (em vez de o frontend mandar os dados já lidos) pra o servidor
// nunca gravar dado que ele mesmo não leu do XML.
const uploadXml = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 200 } });

const lerArquivos = (files) =>
  (files || []).map((f) => {
    try {
      return { arquivo: f.originalname, xml: f.buffer.toString('utf8'), nota: lerNotaFiscal(f.buffer.toString('utf8')) };
    } catch (e) {
      return { arquivo: f.originalname, erro: e.message };
    }
  });

const registrarImportacaoXml = (app, { db, pool, agora, erro500 }) => {
  const montarAnalise = async (lidos) => {
    const fornecedores = await db.all('SELECT id, cnpj, razao_social, nome_fantasia FROM compras_fornecedores WHERE cnpj IS NOT NULL');
    const fornecedorPorCnpj = new Map(fornecedores.map((f) => [f.cnpj, f]));
    const itens = await db.all('SELECT id, codigo, descricao, ncm, unidade, ean FROM compras_itens WHERE ativo = true');
    const itemPorId = new Map(itens.map((i) => [i.id, i]));
    const itemPorEan = new Map(itens.filter((i) => i.ean).map((i) => [i.ean, i]));
    const vinculos = await db.all('SELECT item_id, fornecedor_id, codigo_no_fornecedor FROM compras_item_fornecedor WHERE codigo_no_fornecedor IS NOT NULL');
    const itemPorCodigo = new Map(vinculos.map((v) => [`${v.fornecedor_id}::${v.codigo_no_fornecedor.toLowerCase()}`, v.item_id]));
    const chaves = lidos.filter((l) => l.nota).map((l) => l.nota.chave);
    const jaImportadas = chaves.length
      ? new Set((await db.all(
          `SELECT chave FROM compras_notas WHERE chave IN (${chaves.map((_, i) => `$${i + 1}`).join(', ')})`,
          chaves
        )).map((n) => n.chave))
      : new Set();
    const vistasNesteEnvio = new Set();

    return lidos.map(({ arquivo, nota, erro }) => {
      if (erro) return { arquivo, erro };
      const existente = nota.fornecedor.cnpj ? fornecedorPorCnpj.get(nota.fornecedor.cnpj) : null;
      const duplicadaNoEnvio = vistasNesteEnvio.has(nota.chave);
      vistasNesteEnvio.add(nota.chave);
      return {
        arquivo,
        chave: nota.chave,
        numero: nota.numero,
        serie: nota.serie,
        dataEmissao: nota.dataEmissao,
        naturezaOperacao: nota.naturezaOperacao,
        valorTotal: nota.valorTotal,
        autorizada: nota.autorizada,
        jaImportada: jaImportadas.has(nota.chave),
        duplicadaNoEnvio,
        destinatario: nota.destinatario,
        fornecedor: {
          ...nota.fornecedor,
          existenteId: existente?.id || null,
          existenteNome: existente ? existente.nome_fantasia || existente.razao_social : null,
        },
        itens: nota.itens.map((p) => {
          // 1º pelo código do produto NESTE fornecedor; 2º pelo código de barras (mesmo item de
          // outro fornecedor). Parecidos por descrição/NCM ficam como sugestão pra pessoa decidir.
          const itemId = existente && p.codigo ? itemPorCodigo.get(`${existente.id}::${p.codigo.toLowerCase()}`) : null;
          const porCodigo = itemId ? itemPorId.get(itemId) : null;
          const porEan = !porCodigo && p.ean ? itemPorEan.get(p.ean) : null;
          const reconhecido = porCodigo || porEan || null;
          const sugestoes = reconhecido
            ? []
            : itens
                .map((i) => ({ i, pontos: pontuarSemelhanca(p, i) }))
                .filter((x) => x.pontos >= 0.3)
                .sort((a, b) => b.pontos - a.pontos)
                .slice(0, 5)
                .map(({ i, pontos }) => ({ id: i.id, descricao: i.descricao, codigo: i.codigo, ncm: i.ncm, pontos: Math.round(pontos * 100) / 100 }));
          return {
            ...p,
            itemReconhecido: reconhecido ? { id: reconhecido.id, descricao: reconhecido.descricao, codigo: reconhecido.codigo, por: porEan ? 'ean' : 'codigo' } : null,
            sugestoes,
          };
        }),
      };
    });
  };

  app.post('/compras/xml/analisar', uploadXml.array('arquivos'), async (req, res) => {
    try {
      const lidos = lerArquivos(req.files);
      if (lidos.length === 0) return res.status(400).json({ message: 'Envie ao menos um arquivo XML.' });
      res.json({ notas: await montarAnalise(lidos) });
    } catch (error) {
      erro500(res, 'Erro ao analisar XML', error);
    }
  });

  app.post('/compras/xml/importar', uploadXml.array('arquivos'), async (req, res) => {
    let decisoes;
    try {
      decisoes = JSON.parse(req.body?.decisoes || '{}');
    } catch {
      return res.status(400).json({ message: 'Decisões inválidas.' });
    }
    const lidos = lerArquivos(req.files);
    if (lidos.length === 0) return res.status(400).json({ message: 'Envie ao menos um arquivo XML.' });

    const resultado = [];
    let analise;
    try {
      analise = await montarAnalise(lidos);
    } catch (error) {
      return erro500(res, 'Erro ao importar XML', error);
    }

    for (let idx = 0; idx < analise.length; idx += 1) {
      const nota = analise[idx];
      const { xml } = lidos[idx];
      if (nota.erro) { resultado.push({ arquivo: nota.arquivo, status: 'erro', mensagem: nota.erro }); continue; }
      if (nota.jaImportada || nota.duplicadaNoEnvio) {
        resultado.push({ arquivo: nota.arquivo, numero: nota.numero, status: 'ignorada', mensagem: 'Nota já importada antes.' });
        continue;
      }
      const decisoesNota = decisoes[nota.chave] || {};
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const t = agora('importar-xml');

        // Fornecedor: usa o existente (pelo CNPJ) e só completa campos vazios; senão cria.
        // Procura de novo aqui: outra nota DESTE MESMO envio pode ter acabado de cadastrá-lo
        // (a análise rodou antes de qualquer nota ser gravada).
        const f = nota.fornecedor;
        let fornecedorId = nota.fornecedor.existenteId;
        if (!fornecedorId && f.cnpj) {
          const recente = await client.query('SELECT id FROM compras_fornecedores WHERE cnpj = $1', [f.cnpj]);
          fornecedorId = recente.rows[0]?.id || null;
        }
        const fornecedorJaNoEnvio = !nota.fornecedor.existenteId && Boolean(fornecedorId);
        if (fornecedorId) {
          await client.query(
            `UPDATE compras_fornecedores SET
               nome_fantasia = COALESCE(nome_fantasia, $1), telefone = COALESCE(telefone, $2),
               cidade = COALESCE(cidade, $3), uf = COALESCE(uf, $4)
             WHERE id = $5`,
            [f.nomeFantasia, f.telefone, f.cidade, f.uf, fornecedorId]
          );
        } else {
          const novo = await client.query(
            `INSERT INTO compras_fornecedores (cnpj, razao_social, nome_fantasia, telefone, cidade, uf, criado_em, atualizado_em)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING id`,
            [f.cnpj, f.razaoSocial || '(sem nome na nota)', f.nomeFantasia, f.telefone, f.cidade, f.uf, t]
          );
          fornecedorId = novo.rows[0].id;
        }

        const notaRow = await client.query(
          `INSERT INTO compras_notas (chave, numero, serie, data_emissao, fornecedor_id, valor_total, nome_arquivo, xml, importado_em)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          [nota.chave, nota.numero, nota.serie, nota.dataEmissao, fornecedorId, nota.valorTotal, nota.arquivo, xml, t]
        );
        const notaId = notaRow.rows[0].id;

        let criados = 0, vinculados = 0, ignorados = 0;
        for (const p of nota.itens) {
          // Padrão: se o produto já é reconhecido, vincula a ele; senão cria item novo.
          const d = decisoesNota[p.nItem] || (p.itemReconhecido ? { acao: 'vincular', itemId: p.itemReconhecido.id } : { acao: 'criar' });
          if (d.acao === 'ignorar') { ignorados += 1; continue; }

          let itemId;
          // O mesmo produto pode ter vindo numa nota anterior DESTE envio (fornecedor novo, item
          // acabou de ser criado): aí "criar" usa esse item em vez de duplicar.
          const jaCriadoNoEnvio = fornecedorJaNoEnvio && d.acao !== 'vincular' && p.codigo
            ? (await client.query(
                'SELECT item_id FROM compras_item_fornecedor WHERE fornecedor_id = $1 AND LOWER(codigo_no_fornecedor) = LOWER($2)',
                [fornecedorId, p.codigo]
              )).rows[0]?.item_id
            : null;
          if (jaCriadoNoEnvio) {
            itemId = jaCriadoNoEnvio;
            vinculados += 1;
          } else if (d.acao === 'vincular') {
            itemId = parseInt(d.itemId, 10);
            const existe = await client.query('SELECT id FROM compras_itens WHERE id = $1', [itemId]);
            if (!existe.rows[0]) throw new Error(`Item escolhido pro produto "${p.descricao}" não existe mais.`);
            // A pessoa escolheu, na revisão, trocar a descrição do item pela da nota (ou uma editada).
            const novaDescricao = typeof d.novaDescricao === 'string' ? d.novaDescricao.trim().slice(0, 500) : '';
            if (novaDescricao) {
              await client.query('UPDATE compras_itens SET descricao = $1, atualizado_em = $2 WHERE id = $3', [novaDescricao, t, itemId]);
            }
            vinculados += 1;
          } else {
            const novoItem = await client.query(
              `INSERT INTO compras_itens (descricao, unidade, ncm, categoria, ean, criado_em, atualizado_em)
               VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
              [p.descricao || '(sem descrição na nota)', p.unidade, p.ncm, sugerirCategoria(p.descricao), p.ean, t]
            );
            itemId = novoItem.rows[0].id;
            criados += 1;
          }

          // Item já existente que ainda não tinha código de barras: guarda o desta nota, pra
          // reconhecer o mesmo produto quando vier de outro fornecedor.
          if (p.ean) await client.query('UPDATE compras_itens SET ean = COALESCE(ean, $1) WHERE id = $2', [p.ean, itemId]);

          // Vínculo item ↔ fornecedor com o código do produto na nota. Se esse código estava
          // ligado a OUTRO item desse fornecedor, a pessoa escolheu trocar: move o código.
          if (p.codigo) {
            await client.query(
              `DELETE FROM compras_item_fornecedor
               WHERE fornecedor_id = $1 AND LOWER(codigo_no_fornecedor) = LOWER($2) AND item_id <> $3`,
              [fornecedorId, p.codigo, itemId]
            );
          }
          await client.query(
            `INSERT INTO compras_item_fornecedor (item_id, fornecedor_id, codigo_no_fornecedor, criado_em)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (item_id, fornecedor_id) DO UPDATE SET codigo_no_fornecedor = COALESCE(EXCLUDED.codigo_no_fornecedor, compras_item_fornecedor.codigo_no_fornecedor)`,
            [itemId, fornecedorId, p.codigo, t]
          );

          await client.query(
            `INSERT INTO compras_historico_precos (item_id, fornecedor_id, nota_id, codigo_no_fornecedor, descricao_na_nota,
               unidade, quantidade, valor_unitario, valor_total, data_compra)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [itemId, fornecedorId, notaId, p.codigo, p.descricao, p.unidade, p.quantidade, p.valorUnitario, p.valorTotal, nota.dataEmissao]
          );
          // Último preço pago: só atualiza se essa compra não for mais antiga que a já registrada
          // (importar uma nota velha depois de uma nova não pode "voltar" o preço).
          await client.query(
            `UPDATE compras_itens SET ultimo_preco = $1, data_ultima_compra = $2
             WHERE id = $3 AND (data_ultima_compra IS NULL OR data_ultima_compra <= $2)`,
            [p.valorUnitario, nota.dataEmissao, itemId]
          );
        }

        await client.query('COMMIT');
        resultado.push({
          arquivo: nota.arquivo, numero: nota.numero, status: 'importada',
          fornecedorNovo: !nota.fornecedor.existenteId && !fornecedorJaNoEnvio, itensCriados: criados, itensVinculados: vinculados, itensIgnorados: ignorados,
        });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        console.error('Erro ao importar nota', nota.chave, error.message);
        resultado.push({ arquivo: nota.arquivo, numero: nota.numero, status: 'erro', mensagem: error.message });
      } finally {
        client.release();
      }
    }
    res.json({ resultado });
  });

  // Notas já importadas (mais recentes primeiro), pra conferência.
  app.get('/compras/notas', async (req, res) => {
    try {
      const notas = await db.all(
        `SELECT n.id, n.chave, n.numero, n.serie, n.data_emissao, n.valor_total, n.nome_arquivo, n.importado_em,
                f.razao_social, f.nome_fantasia
         FROM compras_notas n LEFT JOIN compras_fornecedores f ON f.id = n.fornecedor_id
         ORDER BY n.data_emissao DESC, n.id DESC
         LIMIT 200`
      );
      const contagens = await db.all('SELECT nota_id, COUNT(*) AS qtd FROM compras_historico_precos GROUP BY nota_id');
      const qtdPorNota = new Map(contagens.map((c) => [c.nota_id, Number(c.qtd)]));
      res.json(notas.map((n) => ({
        id: n.id, chave: n.chave, numero: n.numero, serie: n.serie, dataEmissao: n.data_emissao,
        valorTotal: n.valor_total == null ? null : Number(n.valor_total), nomeArquivo: n.nome_arquivo,
        importadoEm: n.importado_em, fornecedor: n.nome_fantasia || n.razao_social, qtdItens: qtdPorNota.get(n.id) || 0,
      })));
    } catch (error) {
      erro500(res, 'Erro ao listar notas', error);
    }
  });
};

// ---------- Etapa 3: solicitações de compra ----------
// Admin e PCP criam (a tela fica no menu dos dois). Uma solicitação = um item, quantidade e
// data de necessidade. Nasce "aguardando cotação"; as próximas etapas mudam o status quando
// a cotação é enviada aos fornecedores e quando as respostas chegam.
const STATUS_SOLICITACAO = ['aguardando_cotacao', 'em_cotacao', 'cotada', 'comprada', 'recebida', 'cancelada'];
// Só dá pra editar/cancelar enquanto ninguém comprou; editar só antes de mandar cotação.
const PODE_EDITAR = ['aguardando_cotacao'];
// Depois de mandada a cotação ainda dá pra corrigir quantidade, data e observações (ex.: digitou
// 6000 num item em milheiro querendo dizer peças) — o preço cotado é unitário, então o total do
// comparativo se recalcula sozinho. O item não troca (as cotações são daquele item) e, depois de
// aprovada, nada muda: o pedido já saiu com a quantidade (desfaz a aprovação antes).
const PODE_CORRIGIR_COTADA = ['em_cotacao', 'cotada'];
const PODE_CANCELAR = ['aguardando_cotacao', 'em_cotacao', 'cotada'];

const dataValida = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(`${v}T00:00:00`));

const registrarSolicitacoes = (app, { db, agora, erro500 }) => {
  // Item: um da lista (itemId) OU uma descrição digitada (novoItemDescricao) que ainda não está
  // cadastrada — aí o item é criado junto com a solicitação (categoria pela descrição).
  const validar = async (body) => {
    const quantidade = parseFloat(String(body.quantidade ?? '').replace(',', '.'));
    const resto = { quantidade, dataNecessidade: body.dataNecessidade, observacoes: textoOuNulo(body.observacoes) };
    const itemId = parseInt(body.itemId, 10);
    const novaDescricao = textoOuNulo(body.novoItemDescricao);
    if (!itemId && !novaDescricao) return { erro: 'Escolha o item ou digite a descrição dele.' };
    if (!Number.isFinite(quantidade) || quantidade <= 0) return { erro: 'Informe uma quantidade maior que zero.' };
    if (!dataValida(body.dataNecessidade)) return { erro: 'Informe a data em que o item é necessário.' };
    if (itemId) {
      const item = await db.get('SELECT id, ativo FROM compras_itens WHERE id = $1', [itemId]);
      if (!item) return { erro: 'Item não encontrado.' };
      if (!item.ativo) return { erro: 'Esse item está inativo.' };
      return { itemId, ...resto };
    }
    return { novoItem: { descricao: novaDescricao.slice(0, 300), unidade: textoOuNulo(body.novoItemUnidade) }, ...resto };
  };

  // Cria o item digitado na solicitação (ou reaproveita um com a mesma descrição exata).
  const garantirItem = async (v, t) => {
    if (v.itemId) return { itemId: v.itemId, itemCriado: false };
    const igual = await db.get('SELECT id, ativo FROM compras_itens WHERE LOWER(descricao) = LOWER($1) ORDER BY ativo DESC, id LIMIT 1', [v.novoItem.descricao]);
    if (igual) return { itemId: igual.id, itemCriado: false };
    const novo = await db.get(
      `INSERT INTO compras_itens (descricao, unidade, categoria, criado_em, atualizado_em) VALUES ($1, $2, $3, $4, $4) RETURNING id`,
      [v.novoItem.descricao, v.novoItem.unidade, sugerirCategoria(v.novoItem.descricao), t]
    );
    return { itemId: novo.id, itemCriado: true };
  };

  const buscarSolicitacoes = async (filtroId = null) => {
    const linhas = await db.all(
      `SELECT s.*, i.descricao, i.codigo, i.unidade, i.ultimo_preco
       FROM compras_solicitacoes s JOIN compras_itens i ON i.id = s.item_id
       ${filtroId ? 'WHERE s.id = $1' : ''}
       ORDER BY s.data_necessidade, s.id`,
      filtroId ? [filtroId] : []
    );
    // Quantos fornecedores ATIVOS COM E-MAIL o item tem — sem nenhum, a etapa de cotação
    // não tem pra quem mandar, então a tela avisa já na solicitação.
    const contagens = await db.all(
      `SELECT v.item_id, COUNT(*) AS qtd
       FROM compras_item_fornecedor v JOIN compras_fornecedores f ON f.id = v.fornecedor_id
       WHERE f.ativo = true AND f.email IS NOT NULL
       GROUP BY v.item_id`
    );
    const comEmail = new Map(contagens.map((c) => [c.item_id, Number(c.qtd)]));
    // Fornecedor aprovado (etapa 5). A coluna é criada logo depois das tabelas; se ainda não existir, segue sem.
    const aprovadas = await db.all(
      `SELECT c.solicitacao_id, c.preco_unitario, c.aprovada_em, f.nome_fantasia, f.razao_social
       FROM compras_cotacoes c JOIN compras_fornecedores f ON f.id = c.fornecedor_id
       WHERE c.aprovada = true`
    ).catch(() => []);
    const aprovadaPor = new Map(aprovadas.map((a) => [a.solicitacao_id, a]));
    return linhas.map((s) => ({
      id: s.id,
      itemId: s.item_id,
      itemDescricao: s.descricao,
      itemCodigo: s.codigo,
      unidade: s.unidade,
      ultimoPreco: s.ultimo_preco == null ? null : Number(s.ultimo_preco),
      quantidade: Number(s.quantidade),
      dataNecessidade: s.data_necessidade,
      observacoes: s.observacoes,
      status: s.status,
      solicitante: s.solicitante,
      criadoEm: s.criado_em,
      atualizadoEm: s.atualizado_em,
      recebidaEm: s.recebida_em || null,
      recebidaPor: s.recebida_por || null,
      fornecedoresParaCotacao: comEmail.get(s.item_id) || 0,
      fornecedorAprovado: aprovadaPor.has(s.id) ? (aprovadaPor.get(s.id).nome_fantasia || aprovadaPor.get(s.id).razao_social) : null,
    }));
  };

  app.get('/compras/solicitacoes', async (req, res) => {
    try {
      res.json(await buscarSolicitacoes());
    } catch (error) {
      erro500(res, 'Erro ao listar solicitações', error);
    }
  });

  app.post('/compras/solicitacoes', async (req, res) => {
    try {
      const v = await validar(req.body || {});
      if (v.erro) return res.status(400).json({ message: v.erro });
      const t = agora('criar-solicitacao');
      const { itemId, itemCriado } = await garantirItem(v, t);
      const row = await db.get(
        `INSERT INTO compras_solicitacoes (item_id, quantidade, data_necessidade, observacoes, status, solicitante, criado_em, atualizado_em)
         VALUES ($1, $2, $3, $4, 'aguardando_cotacao', $5, $6, $6) RETURNING id`,
        [itemId, v.quantidade, v.dataNecessidade, v.observacoes, textoOuNulo(req.body.solicitante), t]
      );
      res.status(201).json({ ...(await buscarSolicitacoes(row.id))[0], itemCriado });
    } catch (error) {
      erro500(res, 'Erro ao criar solicitação', error);
    }
  });

  app.put('/compras/solicitacoes/:id', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    try {
      const atual = await db.get('SELECT status, item_id FROM compras_solicitacoes WHERE id = $1', [id]);
      if (!atual) return res.status(404).json({ message: 'Solicitação não encontrada' });
      if (PODE_CORRIGIR_COTADA.includes(atual.status)) {
        // O item tem que ser o mesmo (o inativo também passa: a cotação já foi feita).
        const corpo = { ...(req.body || {}), itemId: atual.item_id, novoItemDescricao: null };
        if (parseInt(req.body?.itemId, 10) !== atual.item_id || textoOuNulo(req.body?.novoItemDescricao)) {
          return res.status(409).json({ message: 'Essa solicitação já foi cotada: dá pra corrigir quantidade, data e observações, mas não o item. Para outro item, cancele e crie uma nova.' });
        }
        const quantidade = parseFloat(String(corpo.quantidade ?? '').replace(',', '.'));
        if (!Number.isFinite(quantidade) || quantidade <= 0) return res.status(400).json({ message: 'Informe uma quantidade maior que zero.' });
        if (!dataValida(corpo.dataNecessidade)) return res.status(400).json({ message: 'Informe a data em que o item é necessário.' });
        await db.run(
          'UPDATE compras_solicitacoes SET quantidade = $1, data_necessidade = $2, observacoes = $3, atualizado_em = $4 WHERE id = $5',
          [quantidade, corpo.dataNecessidade, textoOuNulo(corpo.observacoes), agora('corrigir-solicitacao-cotada'), id]
        );
        return res.json({ ...(await buscarSolicitacoes(id))[0], itemCriado: false });
      }
      if (!PODE_EDITAR.includes(atual.status)) {
        return res.status(409).json({
          message: atual.status === 'comprada'
            ? 'Essa solicitação já tem fornecedor aprovado e o pedido saiu com essa quantidade. Desfaça a aprovação no comparativo antes de corrigir.'
            : 'Essa solicitação não pode mais ser editada.',
        });
      }
      const v = await validar(req.body || {});
      if (v.erro) return res.status(400).json({ message: v.erro });
      const t = agora('editar-solicitacao');
      const { itemId, itemCriado } = await garantirItem(v, t);
      await db.run(
        `UPDATE compras_solicitacoes SET item_id = $1, quantidade = $2, data_necessidade = $3, observacoes = $4, atualizado_em = $5
         WHERE id = $6`,
        [itemId, v.quantidade, v.dataNecessidade, v.observacoes, t, id]
      );
      res.json({ ...(await buscarSolicitacoes(id))[0], itemCriado });
    } catch (error) {
      erro500(res, 'Erro ao editar solicitação', error);
    }
  });

  app.put('/compras/solicitacoes/:id/cancelar', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    try {
      const atual = await db.get('SELECT status FROM compras_solicitacoes WHERE id = $1', [id]);
      if (!atual) return res.status(404).json({ message: 'Solicitação não encontrada' });
      if (!PODE_CANCELAR.includes(atual.status)) {
        return res.status(409).json({ message: `Não dá pra cancelar uma solicitação ${atual.status === 'cancelada' ? 'já cancelada' : atual.status === 'recebida' ? 'já recebida' : 'já comprada'}.` });
      }
      await db.run(
        "UPDATE compras_solicitacoes SET status = 'cancelada', atualizado_em = $1 WHERE id = $2",
        [agora('cancelar-solicitacao'), id]
      );
      res.json((await buscarSolicitacoes(id))[0]);
    } catch (error) {
      erro500(res, 'Erro ao cancelar solicitação', error);
    }
  });

  // Recebido: a mercadoria da compra chegou. Só de "comprada" (aguardando recebimento).
  app.put('/compras/solicitacoes/:id/receber', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    try {
      const atual = await db.get('SELECT status FROM compras_solicitacoes WHERE id = $1', [id]);
      if (!atual) return res.status(404).json({ message: 'Solicitação não encontrada' });
      if (atual.status !== 'comprada') {
        return res.status(409).json({ message: atual.status === 'recebida' ? 'Essa compra já foi recebida.' : 'Só dá pra receber uma solicitação já comprada (com fornecedor aprovado).' });
      }
      const quando = agora('receber-solicitacao');
      const quem = String(req.body?.recebidoPor || '').trim().slice(0, 120) || null;
      await db.run(
        "UPDATE compras_solicitacoes SET status = 'recebida', recebida_em = $1, recebida_por = $2, atualizado_em = $1 WHERE id = $3",
        [quando, quem, id]
      );
      res.json((await buscarSolicitacoes(id))[0]);
    } catch (error) {
      erro500(res, 'Erro ao marcar como recebida', error);
    }
  });

  // Desfazer recebimento (clicou por engano): volta para aguardando recebimento.
  app.put('/compras/solicitacoes/:id/desfazer-recebimento', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    try {
      const atual = await db.get('SELECT status FROM compras_solicitacoes WHERE id = $1', [id]);
      if (!atual) return res.status(404).json({ message: 'Solicitação não encontrada' });
      if (atual.status !== 'recebida') return res.status(409).json({ message: 'Essa solicitação não está como recebida.' });
      await db.run(
        "UPDATE compras_solicitacoes SET status = 'comprada', recebida_em = NULL, recebida_por = NULL, atualizado_em = $1 WHERE id = $2",
        [agora('desfazer-recebimento'), id]
      );
      res.json((await buscarSolicitacoes(id))[0]);
    } catch (error) {
      erro500(res, 'Erro ao desfazer recebimento', error);
    }
  });
};

// ---------- Etapa 4: envio da cotação por e-mail (em lote) ----------
// A pessoa marca VÁRIAS solicitações e o app agrupa por fornecedor: cada fornecedor recebe UM
// e-mail só, com todos os itens marcados que ele vende (ex.: terminal fêmea 6,3 + terminal
// positive lock num e-mail pro fornecedor de terminais). Nunca em cópia: um fornecedor não vê
// o outro. Cada item vem numerado e com a referência da solicitação (S000123) e campos de preço
// e prazo próprios; pagamento/frete/validade vêm uma vez só no fim. As observações das
// solicitações são internas e NÃO vão no e-mail.
// Nome vem de Configurações (cache em memória, atualizado ao salvar).
const nomeEmpresa = () => require('./empresaConfig').obter().nome;
const ABERTAS_PRA_COTACAO = ['aguardando_cotacao', 'em_cotacao'];

const codigoEnvio = (envioId) => `COT-${String(envioId).padStart(6, '0')}`;
const referenciaSolicitacao = (solicitacaoId) => `S${String(solicitacaoId).padStart(6, '0')}`;

const formatarQuantidade = (n) => Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 4 });
const formatarDataBr = (iso) => {
  const [a, m, d] = String(iso || '').slice(0, 10).split('-');
  return a && m && d ? `${d}/${m}/${a}` : String(iso || '');
};

// itens: [{ solicitacao, item, codigoNoFornecedor }]
const montarEmailCotacao = ({ codigo, fornecedor, itens }) => {
  const resumo = itens.length === 1 ? itens[0].item.descricao : `${itens.length} itens`;
  const assunto = `[${codigo}] Cotação ${nomeEmpresa()} – ${resumo}`;
  const blocos = itens.map(({ solicitacao, item, codigoNoFornecedor }, i) => [
    `ITEM ${i + 1} — Ref. ${referenciaSolicitacao(solicitacao.id)}`,
    `Produto: ${item.descricao}`,
    codigoNoFornecedor ? `Seu código: ${codigoNoFornecedor}` : null,
    item.especificacao ? `Especificação: ${item.especificacao}` : null,
    `Quantidade: ${formatarQuantidade(solicitacao.quantidade)}${item.unidade ? ` ${item.unidade}` : ''}`,
    `Precisamos até: ${formatarDataBr(solicitacao.data_necessidade)}`,
    'Preço unitário (R$):',
    'Prazo de entrega (dias):',
  ].filter(Boolean).join('\n'));
  const corpo = [
    `Prezado(a) ${fornecedor.contato || fornecedor.nome_fantasia || fornecedor.razao_social},`,
    '',
    `A ${nomeEmpresa()} solicita cotação para ${itens.length === 1 ? 'o item abaixo' : `os ${itens.length} itens abaixo`}.`,
    `Por favor, RESPONDA ESTE E-MAIL mantendo o assunto e preencha os campos de ${itens.length === 1 ? 'preço e prazo' : 'cada item'}:`,
    '',
    blocos.join('\n\n'),
    '',
    'CONDIÇÕES GERAIS',
    'Condição de pagamento:',
    'Frete (CIF ou FOB):',
    'Validade da proposta:',
    'Observações:',
    '',
    `Código da cotação: ${codigo}`,
    '',
    'Atenciosamente,',
    `Setor de Compras — ${nomeEmpresa()}`,
  ].join('\n');
  return { assunto, corpo };
};

const registrarCotacoes = (app, { db, agora, erro500, transporter, emailRemetente }) => {
  // Monta o plano de envio: pra cada fornecedor ligado a algum item das solicitações escolhidas,
  // quais itens ele vai receber agora e quais já recebeu antes (esses não são repetidos).
  const montarPlano = async (solicitacaoIds) => {
    const ids = [...new Set((solicitacaoIds || []).map(Number).filter(Boolean))];
    if (ids.length === 0) return { erro: 'Escolha ao menos uma solicitação.' };
    const marcadores = ids.map((_, i) => `$${i + 1}`).join(', ');
    const solicitacoes = await db.all(`SELECT * FROM compras_solicitacoes WHERE id IN (${marcadores}) ORDER BY id`, ids);
    if (solicitacoes.length !== ids.length) return { erro: 'Alguma solicitação escolhida não existe mais.', status: 404 };
    const fechadas = solicitacoes.filter((s) => !ABERTAS_PRA_COTACAO.includes(s.status));
    if (fechadas.length) {
      return { erro: `Solicitação ${fechadas.map((s) => `#${s.id}`).join(', ')} não está mais aberta pra cotação.`, status: 409 };
    }
    const itemIds = [...new Set(solicitacoes.map((s) => s.item_id))];
    const itens = await db.all(`SELECT * FROM compras_itens WHERE id IN (${itemIds.map((_, i) => `$${i + 1}`).join(', ')})`, itemIds);
    const itemPorId = new Map(itens.map((i) => [i.id, i]));
    const vinculos = await db.all(
      `SELECT v.item_id, v.codigo_no_fornecedor, f.*
       FROM compras_item_fornecedor v JOIN compras_fornecedores f ON f.id = v.fornecedor_id
       WHERE v.item_id IN (${itemIds.map((_, i) => `$${i + 1}`).join(', ')})`,
      itemIds
    );
    const jaCotadas = await db.all(
      `SELECT c.solicitacao_id, c.fornecedor_id, e.status, e.enviado_em, e.codigo
       FROM compras_cotacoes c JOIN compras_cotacao_envios e ON e.id = c.envio_id
       WHERE c.solicitacao_id IN (${marcadores})`,
      ids
    );
    const recebida = new Map(jaCotadas.filter((c) => c.status === 'enviada').map((c) => [`${c.solicitacao_id}::${c.fornecedor_id}`, c]));

    const porFornecedor = new Map();
    for (const s of solicitacoes) {
      for (const v of vinculos.filter((x) => x.item_id === s.item_id)) {
        if (!porFornecedor.has(v.id)) porFornecedor.set(v.id, { fornecedor: v, itens: [], jaRecebidos: [] });
        const grupo = porFornecedor.get(v.id);
        const entrada = { solicitacao: s, item: itemPorId.get(s.item_id), codigoNoFornecedor: v.codigo_no_fornecedor };
        const anterior = recebida.get(`${s.id}::${v.id}`);
        if (anterior) grupo.jaRecebidos.push({ ...entrada, envio: anterior });
        else grupo.itens.push(entrada);
      }
    }
    const grupos = [...porFornecedor.values()].sort((a, b) =>
      (a.fornecedor.nome_fantasia || a.fornecedor.razao_social).localeCompare(b.fornecedor.nome_fantasia || b.fornecedor.razao_social, 'pt-BR')
    );
    const semFornecedor = solicitacoes
      .filter((s) => !vinculos.some((v) => v.item_id === s.item_id && v.ativo && v.email))
      .map((s) => ({ id: s.id, descricao: itemPorId.get(s.item_id)?.descricao }));
    return { solicitacoes, grupos, semFornecedor };
  };

  const motivoBloqueio = (g) => {
    if (!g.fornecedor.ativo) return 'Fornecedor inativo';
    if (!g.fornecedor.email) return 'Sem e-mail cadastrado';
    if (g.itens.length === 0) return 'Já recebeu todos esses itens';
    return null;
  };

  const resumoItem = ({ solicitacao, item }) => ({
    solicitacaoId: solicitacao.id,
    referencia: referenciaSolicitacao(solicitacao.id),
    descricao: item.descricao,
    quantidade: Number(solicitacao.quantidade),
    unidade: item.unidade,
  });

  app.post('/compras/cotacoes/previa', async (req, res) => {
    try {
      const plano = await montarPlano(req.body?.solicitacaoIds);
      if (plano.erro) return res.status(plano.status || 400).json({ message: plano.erro });
      res.json({
        remetente: emailRemetente || null,
        semFornecedor: plano.semFornecedor,
        fornecedores: plano.grupos.map((g) => {
          const motivo = motivoBloqueio(g);
          return {
            id: g.fornecedor.id,
            nome: g.fornecedor.nome_fantasia || g.fornecedor.razao_social,
            email: g.fornecedor.email,
            podeEnviar: !motivo,
            motivo,
            itens: g.itens.map(resumoItem),
            jaRecebidos: g.jaRecebidos.map((x) => ({ ...resumoItem(x), codigo: x.envio.codigo, enviadoEm: x.envio.enviado_em })),
            // Prévia com o código que ESSE envio vai ter só é conhecida ao enviar; mostra o formato.
            previa: g.itens.length ? montarEmailCotacao({ codigo: 'COT-XXXXXX', fornecedor: g.fornecedor, itens: g.itens }) : null,
          };
        }),
      });
    } catch (error) {
      erro500(res, 'Erro ao montar cotação', error);
    }
  });

  app.post('/compras/cotacoes/enviar', async (req, res) => {
    try {
      if (!transporter || !emailRemetente) {
        return res.status(503).json({ message: 'E-mail de compras não configurado (COMPRAS_EMAIL_USER/COMPRAS_EMAIL_PASS ou EMAIL_USER/EMAIL_PASS).' });
      }
      const plano = await montarPlano(req.body?.solicitacaoIds);
      if (plano.erro) return res.status(plano.status || 400).json({ message: plano.erro });
      const escolhidos = Array.isArray(req.body?.fornecedorIds) ? req.body.fornecedorIds.map(Number) : null;
      const alvos = plano.grupos.filter((g) => !motivoBloqueio(g) && (!escolhidos || escolhidos.includes(g.fornecedor.id)));
      if (alvos.length === 0) {
        return res.status(400).json({ message: 'Nenhum fornecedor apto a receber (precisa estar ativo, ter e-mail e ter algum item ainda não cotado).' });
      }

      const resultado = [];
      const solicitacoesComEnvio = new Set();
      for (const g of alvos) {
        const f = g.fornecedor;
        // Cria o envio primeiro pra ter o id -> código (COT-000045) que vai no assunto.
        const envio = await db.get(
          `INSERT INTO compras_cotacao_envios (fornecedor_id, email_destino, status, enviado_em)
           VALUES ($1, $2, 'enviando', $3) RETURNING id`,
          [f.id, f.email, agora('enviar-cotacao')]
        );
        const codigo = codigoEnvio(envio.id);
        const { assunto, corpo } = montarEmailCotacao({ codigo, fornecedor: f, itens: g.itens });
        let status = 'enviada', erro = null, messageId = null;
        try {
          const info = await transporter.sendMail({
            from: `"Compras ${nomeEmpresa()}" <${emailRemetente}>`,
            replyTo: emailRemetente,
            to: f.email,
            subject: assunto,
            text: corpo,
            headers: { 'X-Cotacao': codigo },
          });
          messageId = info?.messageId || null;
        } catch (e) {
          status = 'erro';
          erro = e.message;
          console.error(`Erro ao enviar cotação ${codigo}:`, e.message);
        }
        await db.run(
          `UPDATE compras_cotacao_envios SET codigo = $1, assunto = $2, corpo = $3, message_id = $4, status = $5, erro = $6
           WHERE id = $7`,
          [codigo, assunto, corpo, messageId, status, erro, envio.id]
        );
        // Liga cada item a este envio. Se uma tentativa anterior tinha falhado, aponta pra nova.
        for (const { solicitacao } of g.itens) {
          await db.run(
            `INSERT INTO compras_cotacoes (solicitacao_id, fornecedor_id, envio_id) VALUES ($1, $2, $3)
             ON CONFLICT (solicitacao_id, fornecedor_id) DO UPDATE SET envio_id = EXCLUDED.envio_id`,
            [solicitacao.id, f.id, envio.id]
          );
          if (status === 'enviada') solicitacoesComEnvio.add(solicitacao.id);
        }
        resultado.push({
          fornecedorId: f.id, nome: f.nome_fantasia || f.razao_social, email: f.email,
          codigo, status, erro, itens: g.itens.map(resumoItem),
        });
      }

      for (const id of solicitacoesComEnvio) {
        await db.run(
          "UPDATE compras_solicitacoes SET status = 'em_cotacao', atualizado_em = $1 WHERE id = $2 AND status = 'aguardando_cotacao'",
          [agora('enviar-cotacao'), id]
        );
      }
      const enviados = resultado.filter((r) => r.status === 'enviada').length;
      res.json({ enviados, falhas: resultado.length - enviados, resultado });
    } catch (error) {
      erro500(res, 'Erro ao enviar cotação', error);
    }
  });
};


module.exports = { registrarCompras, inicializarTabelasCompras, STATUS_SOLICITACAO, montarEmailCotacao, codigoEnvio };

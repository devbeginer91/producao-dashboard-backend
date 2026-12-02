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
};

const registrarCompras = (app, { db, formatDateToLocalISO }) => {
  inicializarTabelasCompras(db).catch((err) => console.error('Erro ao criar tabelas de compras:', err.message));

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
        textoOuNulo(body.email),
        textoOuNulo(body.telefone),
        textoOuNulo(body.contato),
        textoOuNulo(body.cidade),
        uf ? uf.toUpperCase().slice(0, 2) : null,
        textoOuNulo(body.condicaoPagamento),
        prazo,
        textoOuNulo(body.observacoes),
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
           condicao_pagamento, prazo_medio_entrega, observacoes, criado_em, atualizado_em)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12) RETURNING *`,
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
           observacoes = $11, ativo = $12, atualizado_em = $13
         WHERE id = $14 RETURNING *`,
        [...valores, ativo, agora('editar-fornecedor'), id]
      );
      if (!row) return res.status(404).json({ message: 'Fornecedor não encontrado' });
      res.json(mapearFornecedor(row));
    } catch (error) {
      erro500(res, 'Erro ao editar fornecedor', error);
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
      const contagens = await db.all(
        'SELECT item_id, COUNT(*) AS qtd FROM compras_item_fornecedor GROUP BY item_id'
      );
      const qtdPorItem = new Map(contagens.map((c) => [c.item_id, Number(c.qtd)]));
      res.json(linhas.map((i) => ({ ...mapearItem(i), qtdFornecedores: qtdPorItem.get(i.id) || 0 })));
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
      res.json({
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
};

module.exports = { registrarCompras, inicializarTabelasCompras };

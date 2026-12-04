// Leitura do XML da NF-e (layout 4.00, também aceita o 3.10) pra importação de notas de compra.
// Só extrai os dados — não toca no banco. Aceita tanto o XML "processado" (<nfeProc>, que é o
// que o fornecedor costuma mandar, com o protocolo de autorização) quanto o <NFe> sozinho.
const { XMLParser } = require('fast-xml-parser');

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  removeNSPrefix: true,
  // Tudo como texto: código de produto, CNPJ e NCM podem ter zero à esquerda.
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: (nome) => nome === 'det',
});

const somenteDigitos = (v) => String(v ?? '').replace(/\D/g, '');
const numero = (v) => {
  const n = parseFloat(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};
const texto = (v) => {
  const t = String(v ?? '').trim();
  return t === '' ? null : t;
};

// "2026-11-18T10:20:00-03:00" -> "2026-11-18 10:20:00" (hora local da nota, sem fuso).
// Layout antigo (2.00) tinha só <dEmi>2026-11-18</dEmi>.
const dataEmissao = (ide) => {
  if (ide.dhEmi) return String(ide.dhEmi).slice(0, 19).replace('T', ' ');
  if (ide.dEmi) return `${String(ide.dEmi).slice(0, 10)} 00:00:00`;
  return null;
};

const lerNotaFiscal = (conteudoXml) => {
  let doc;
  try {
    doc = parser.parse(String(conteudoXml));
  } catch (e) {
    throw new Error('Arquivo não é um XML válido.');
  }
  const nfe = doc.nfeProc?.NFe || doc.NFe;
  const inf = nfe?.infNFe;
  if (!inf) throw new Error('Esse XML não é uma NF-e (não encontrei <infNFe>).');

  const chave = somenteDigitos(doc.nfeProc?.protNFe?.infProt?.chNFe) || somenteDigitos(inf['@Id']);
  if (chave.length !== 44) throw new Error('Não encontrei a chave de acesso (44 dígitos) da nota.');

  const ide = inf.ide || {};
  const emit = inf.emit || {};
  const ender = emit.enderEmit || {};
  const dest = inf.dest || {};
  const total = inf.total?.ICMSTot || {};

  const itens = (inf.det || []).map((det) => {
    const p = det.prod || {};
    return {
      nItem: parseInt(det['@nItem'], 10),
      codigo: texto(p.cProd),
      descricao: texto(p.xProd),
      ncm: somenteDigitos(p.NCM) || null,
      cfop: texto(p.CFOP),
      unidade: texto(p.uCom),
      quantidade: numero(p.qCom),
      valorUnitario: numero(p.vUnCom),
      valorTotal: numero(p.vProd),
      ean: /^\d{8,14}$/.test(String(p.cEAN || '')) ? String(p.cEAN) : null,
    };
  });
  if (itens.length === 0) throw new Error('A nota não tem produtos.');

  return {
    chave,
    numero: texto(ide.nNF),
    serie: texto(ide.serie),
    dataEmissao: dataEmissao(ide),
    naturezaOperacao: texto(ide.natOp),
    valorTotal: numero(total.vNF),
    autorizada: Boolean(doc.nfeProc?.protNFe),
    fornecedor: {
      cnpj: somenteDigitos(emit.CNPJ || emit.CPF) || null,
      razaoSocial: texto(emit.xNome),
      nomeFantasia: texto(emit.xFant),
      telefone: texto(ender.fone),
      cidade: texto(ender.xMun),
      uf: texto(ender.UF),
    },
    destinatario: {
      cnpj: somenteDigitos(dest.CNPJ || dest.CPF) || null,
      nome: texto(dest.xNome),
    },
    itens,
  };
};

// Pontua o quanto um item cadastrado parece com o produto da nota: mesmo NCM pesa mais,
// e soma a proporção de palavras da descrição em comum. Usado só pra SUGERIR — quem decide
// o vínculo é a pessoa na tela de revisão.
const normalizarPalavras = (t) =>
  String(t || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9,.]+/g, ' ')
    .split(' ')
    .filter((p) => p.length >= 2);

const pontuarSemelhanca = (produto, item) => {
  const a = new Set(normalizarPalavras(produto.descricao));
  const b = new Set(normalizarPalavras(item.descricao));
  const comuns = [...a].filter((p) => b.has(p)).length;
  const palavras = a.size && b.size ? comuns / Math.max(a.size, b.size) : 0;
  const mesmoNcm = produto.ncm && item.ncm && produto.ncm === item.ncm ? 0.5 : 0;
  return mesmoNcm + palavras;
};

// Categoria pela descrição da nota. Vale a palavra que aparece PRIMEIRO: "TERMINAL P/ CABO 2,5"
// é terminal; "CONECTOR 2 VIAS C/ TERMINAL" é conector. "TERMO" (termo-retrátil) não é terminal.
const PADROES_CATEGORIA = [
  ['Terminal', /\bterm(inal|inais|\.|\b)/],
  ['Conector', /\bcon(ec|et)|\bconnector/],
  ['Cabo', /\bcab(os?|inhos?)\b|\bcab\.|\bfios?\b/],
];
const sugerirCategoria = (descricao) => {
  const t = String(descricao || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let melhor = null;
  for (const [categoria, re] of PADROES_CATEGORIA) {
    const m = t.match(re);
    if (m && (!melhor || m.index < melhor.index)) melhor = { categoria, index: m.index };
  }
  return melhor ? melhor.categoria : 'Outros';
};

module.exports = { lerNotaFiscal, pontuarSemelhanca, sugerirCategoria };

// Pedido de compra em PDF (vai anexado no e-mail do pedido), no modelo do pedido da empresa:
// cabeçalho com logo e dados da empresa, dados do fornecedor, condições, tabela de itens e totais.
const PDFDocument = require('pdfkit');
const empresaConfig = require('./empresaConfig');

// Dados da empresa vêm de Configurações → "Dados para documentos" (lidos a cada PDF, então
// uma alteração salva vale no próximo pedido sem reiniciar). Campo vazio = linha omitida.
const dadosEmpresa = () => {
  const c = empresaConfig.obter();
  const logo = empresaConfig.obterLogo();
  return {
    razao: c.razaoSocial || c.nome,
    nome: c.nome,
    fone: c.telefone,
    endereco: c.endereco,
    cidade: c.cidade,
    cnpj: c.cnpj,
    ie: c.ie,
    email: c.emailResposta,
    // pdfkit só desenha PNG/JPG; logo em SVG fica de fora do PDF.
    logo: logo && logo.mime !== 'image/svg+xml' ? logo.buf : null,
  };
};

const num = (v, casas = 2, max = casas) =>
  Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: max });
const dataBr = (iso) => {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
};
const cnpjBr = (v) => {
  const d = String(v || '').replace(/\D/g, '');
  return d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : v || '';
};

// Valores do pedido (1 item por cotação aprovada). Preço sem imposto; IPI/ST por fora somam no total.
const calcularValores = (d) => {
  const qtd = Number(d.quantidade) || 0;
  const preco = Number(d.preco_unitario) || 0;
  const produtos = preco * qtd;
  const ipiPct = d.ipi_percentual == null ? null : Number(d.ipi_percentual);
  const ipi = ipiPct && d.ipi_incluso !== true ? (produtos * ipiPct) / 100 : 0;
  let st = 0;
  if (d.icms_st_incluso !== true) {
    if (d.icms_st_valor_unitario != null) st = Number(d.icms_st_valor_unitario) * qtd;
    else if (d.icms_st_percentual != null) st = (produtos * Number(d.icms_st_percentual)) / 100;
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  return { qtd, preco, ipiPct, produtos: r2(produtos), ipi: r2(ipi), st: r2(st), total: r2(produtos + ipi + st) };
};

// d = dados do pedido (ver buscarDadosPedido); codigo = PED-000123; emissao = 'AAAA-MM-DD...'
const gerarPedidoPdf = (d, { codigo, emissao }) =>
  new Promise((resolve, reject) => {
    const EMPRESA = dadosEmpresa();
    const doc = new PDFDocument({ size: 'A4', margin: 30, info: { Title: `Pedido de Compra ${codigo}`, Author: EMPRESA.razao } });
    const partes = [];
    doc.on('data', (p) => partes.push(p));
    doc.on('end', () => resolve(Buffer.concat(partes)));
    doc.on('error', reject);

    const E = 30;
    const D = doc.page.width - 30;
    const L = D - E;
    const linha = (y, dupla = false) => {
      doc.moveTo(E, y).lineTo(D, y).lineWidth(0.8).stroke('#000');
      if (dupla) doc.moveTo(E, y + 2.5).lineTo(D, y + 2.5).stroke('#000');
    };

    // ---- Cabeçalho ----
    let xEmp = E;
    if (EMPRESA.logo) {
      try { doc.image(EMPRESA.logo, E, 30, { fit: [125, 75] }); xEmp = 170; } catch (e) { /* logo ilegível, segue sem */ }
    }
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#000');
    const documento = [EMPRESA.cnpj && `CNPJ ${EMPRESA.cnpj}`, EMPRESA.ie && `INSC. ${EMPRESA.ie}`].filter(Boolean).join('    ');
    [EMPRESA.razao.toUpperCase(), EMPRESA.fone && `FONE ${EMPRESA.fone}`, EMPRESA.endereco.toUpperCase(),
      EMPRESA.cidade.toUpperCase(), documento, EMPRESA.email && `EMAIL: ${EMPRESA.email}`]
      .filter(Boolean)
      .forEach((t, i) => doc.text(t, xEmp, 32 + i * 12, { width: 400 - xEmp - 5, lineBreak: false, ellipsis: true }));
    doc.fontSize(13).text('PEDIDO DE COMPRA', 405, 34, { width: D - 405, align: 'right' });
    doc.fontSize(15).text(`Nº ${codigo}`, 405, 52, { width: D - 405, align: 'right' });
    doc.font('Helvetica').fontSize(10).text(`Emissão: ${dataBr(emissao)}`, 405, 76, { width: D - 405, align: 'right' });
    linha(110);

    // ---- Fornecedor ----
    let y = 116;
    doc.font('Helvetica-Bold').fontSize(10).text('DADOS DO FORNECEDOR', E, y, { width: L, align: 'center' });
    y += 18;
    const campo = (rotulo, valor, x, larguraRotulo, largura) => {
      doc.font('Helvetica-Bold').fontSize(9).text(rotulo, x, y, { width: larguraRotulo, lineBreak: false });
      doc.font('Helvetica').text(valor || '', x + larguraRotulo, y, { width: largura - larguraRotulo - 6, height: 11, ellipsis: true });
    };
    const cidade = [d.cidade, d.uf].filter(Boolean).join(' - ');
    const pares = [
      [['Razão social', d.razao_social], null],
      [['Fantasia', d.nome_fantasia], ['CNPJ', cnpjBr(d.cnpj)]],
      [['Contato', d.contato], ['Telefone', d.telefone]],
      [['E-mail', d.fornecedor_email], ['Cidade', cidade]],
    ];
    for (const [a, b] of pares) {
      campo(a[0], a[1], E, 70, b ? 330 : L);
      if (b) campo(b[0], b[1], E + 345, 55, L - 345);
      y += 14;
    }
    y += 4;
    linha(y);

    // ---- Condições ----
    y += 8;
    const prazo = d.prazo_entrega_dias == null ? '' : d.prazo_entrega_dias === 0 ? 'Pronta entrega' : `${d.prazo_entrega_dias} dia(s)`;
    const condicoes = [
      [['PRAZO DE ENTREGA:', prazo], ['PRECISAMOS ATÉ:', dataBr(d.data_necessidade)]],
      [['COND. PAGTO.:', d.condicao_pagamento], ['FRETE:', d.frete]],
      [['TRANSPORTADORA:', d.transportadora], ['REF. COTAÇÃO:', d.codigo_envio]],
    ];
    for (const [a, b] of condicoes) {
      campo(a[0], a[1], E, 110, 330);
      campo(b[0], b[1], E + 345, 95, L - 345);
      y += 15;
    }
    y += 4;
    linha(y, true);

    // ---- Itens ----
    y += 9;
    const v = calcularValores(d);
    const cols = [
      { t: 'REFERÊNCIA', w: 62, a: 'left' },
      { t: 'DESCRIÇÃO', w: 198, a: 'left' },
      { t: 'QTDE', w: 52, a: 'right' },
      { t: 'UN', w: 28, a: 'center' },
      { t: 'VLR UNIT', w: 60, a: 'right' },
      { t: '% IPI', w: 36, a: 'right' },
      { t: 'VLR IPI', w: 44, a: 'right' },
      { t: 'VLR TOTAL', w: L - 480, a: 'right' },
    ];
    const celulas = (valores, fonte, tamanho, yy) => {
      let x = E;
      let altura = 0;
      cols.forEach((c, i) => {
        doc.font(fonte).fontSize(tamanho);
        const opc = { width: c.w - 4, align: c.a };
        doc.text(String(valores[i] ?? ''), x + 2, yy, opc);
        altura = Math.max(altura, doc.heightOfString(String(valores[i] ?? ''), opc));
        x += c.w;
      });
      return altura;
    };
    celulas(cols.map((c) => c.t), 'Helvetica-Bold', 8.5, y);
    y += 14;
    const descricao = [d.descricao, d.especificacao ? `Espec.: ${d.especificacao}` : null].filter(Boolean).join('\n');
    const h = celulas([
      d.codigo_no_fornecedor || '',
      descricao,
      num(v.qtd, 0, 4),
      d.unidade || 'UN',
      num(v.preco, 2, 4),
      v.ipiPct == null ? '0,00' : num(v.ipiPct),
      d.ipi_incluso === true && v.ipiPct ? 'incluso' : num(v.ipi),
      num(v.produtos + v.ipi),
    ], 'Helvetica', 8.5, y);
    y += h + 6;
    linha(y);

    // ---- Totais ----
    y += 6;
    const total = (rotulo, valor) => {
      doc.font('Helvetica-Bold').fontSize(10).text(rotulo, E + 300, y, { width: 160, align: 'right' });
      doc.text(num(valor), E + 460, y, { width: L - 462, align: 'right' });
      y += 16;
    };
    total('PRODUTOS (R$)', v.produtos);
    if (v.ipi) total('IPI (R$)', v.ipi);
    if (v.st) total('ICMS-ST (R$)', v.st);
    doc.moveTo(E + 330, y - 2).lineTo(D, y - 2).lineWidth(0.5).stroke('#000');
    y += 3;
    total('TOTAL (R$)', v.total);
    linha(y + 2);

    // ---- Observações / instruções ----
    y += 12;
    doc.font('Helvetica-Bold').fontSize(10).text('Observações:', E, y);
    y += 16;
    const obs = [];
    if (d.ipi_incluso === true && v.ipiPct) obs.push(`IPI de ${num(v.ipiPct)}% incluso no valor unitário.`);
    if (d.icms_st_incluso === true && (d.icms_st_valor_unitario != null || d.icms_st_percentual != null)) obs.push('ICMS-ST incluso no valor unitário.');
    obs.forEach((t) => { doc.font('Helvetica').fontSize(9).text(t, E, y, { width: L }); y = doc.y + 3; });

    y += 6;
    const instrucoes = [
      `O NÚMERO DESTE PEDIDO (${codigo}) DEVE CONSTAR NA NOTA FISCAL.`,
      'Por favor, confirme o recebimento deste pedido respondendo o e-mail.',
    ];
    const alturaCaixa = 14 + instrucoes.length * 14;
    doc.rect(E, y, L, alturaCaixa).lineWidth(1).stroke('#000');
    instrucoes.forEach((t, i) => doc.font(i === 0 ? 'Helvetica-Bold' : 'Helvetica').fontSize(i === 0 ? 10.5 : 9)
      .text(t, E + 8, y + 8 + i * 15, { width: L - 16, align: 'center' }));

    doc.font('Helvetica').fontSize(7.5).fillColor('#555')
      .text(`Setor de Compras — ${EMPRESA.nome}${EMPRESA.email ? ` · ${EMPRESA.email}` : ''}`, E, doc.page.height - 45, { width: L, align: 'center', lineBreak: false });

    doc.end();
  });

module.exports = { gerarPedidoPdf, calcularValoresPedido: calcularValores };

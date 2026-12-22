// Configuração da empresa (nome, logo, e-mails, rótulo do código interno e dados para
// documentos). Fica numa tabela de UMA linha só (id = 1), com o logo dentro do banco
// (bytea) — o disco do Render não é permanente, então nada disso pode ser arquivo.
//
// O resto do backend lê pelo cache em memória (obter(), obterLogo(), destinatariosAlerta()…),
// que é recarregado na hora em que o admin salva — não precisa reiniciar o servidor.
// Também recarrega sozinho a cada 60 s, para o caso de haver mais de uma instância.
const multer = require('multer');

const PADRAO = Object.freeze({
  nome: 'Minha Empresa',
  rotuloCodigoInterno: 'Código interno',
  siglaOrdem: 'OS',
  emailsAlerta: [],
  emailFinanceiro: '',
  emailResposta: '',
  razaoSocial: '',
  cnpj: '',
  ie: '',
  telefone: '',
  endereco: '',
  cidade: '',
  logoMime: null,
  logoVersao: null,
  atualizadoEm: null,
});

const LOGO_MAX_BYTES = 1024 * 1024; // 1 MB

// Como a empresa chama a ordem: OS (ordem de serviço) ou OP (ordem de produção).
const ORDENS = {
  OS: { sigla: 'OS', nome: 'Ordem de Serviço', plural: 'Ordens de Serviço' },
  OP: { sigla: 'OP', nome: 'Ordem de Produção', plural: 'Ordens de Produção' },
};
const MAX_EMAILS_ALERTA = 10;

let db = null;
let atual = { ...PADRAO };
let logo = null; // { buf, mime, versao }

// ---------- leitura ----------
const linhaParaConfig = (r) => ({
  nome: r.nome || PADRAO.nome,
  rotuloCodigoInterno: r.rotulo_codigo_interno || PADRAO.rotuloCodigoInterno,
  siglaOrdem: ORDENS[r.sigla_ordem] ? r.sigla_ordem : PADRAO.siglaOrdem,
  emailsAlerta: (r.emails_alerta || '').split(',').map((e) => e.trim()).filter(Boolean),
  emailFinanceiro: r.email_financeiro || '',
  emailResposta: r.email_resposta || '',
  razaoSocial: r.razao_social || '',
  cnpj: r.cnpj || '',
  ie: r.ie || '',
  telefone: r.telefone || '',
  endereco: r.endereco || '',
  cidade: r.cidade || '',
  logoMime: r.logo_mime || null,
  logoVersao: r.logo_mime ? Number(r.logo_versao) : null,
  atualizadoEm: r.atualizado_em || null,
});

const recarregar = async () => {
  if (!db) return;
  const r = await db.get('SELECT * FROM empresa_config WHERE id = 1');
  if (!r) {
    atual = { ...PADRAO };
    logo = null;
    return;
  }
  atual = linhaParaConfig(r);
  logo = r.logo && r.logo_mime ? { buf: r.logo, mime: r.logo_mime, versao: Number(r.logo_versao) } : null;
};

// valoresIniciais (opcional): função que devolve os dados a gravar UMA vez, quando a tabela
// ainda está vazia (ex.: primeira subida depois da atualização). Depois disso, vale a tela.
const iniciar = async (dbExterno, { valoresIniciais } = {}) => {
  db = dbExterno;
  await db.run(`
    CREATE TABLE IF NOT EXISTS empresa_config (
      id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      nome TEXT NOT NULL,
      rotulo_codigo_interno TEXT,
      sigla_ordem TEXT,
      emails_alerta TEXT,
      email_financeiro TEXT,
      email_resposta TEXT,
      razao_social TEXT,
      cnpj TEXT,
      ie TEXT,
      telefone TEXT,
      endereco TEXT,
      cidade TEXT,
      logo BYTEA,
      logo_mime TEXT,
      logo_versao INTEGER NOT NULL DEFAULT 0,
      atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await db.run('ALTER TABLE empresa_config ADD COLUMN IF NOT EXISTS sigla_ordem TEXT');
  if (valoresIniciais) {
    const existe = await db.get('SELECT 1 AS ok FROM empresa_config WHERE id = 1');
    if (!existe) {
      const v = valoresIniciais();
      const { dados, erros } = validarCampos(v);
      if (erros) {
        console.error('Configuração inicial da empresa inválida, não gravada:', JSON.stringify(erros));
      } else {
        const logoOk = v.logo && validarLogo({ buffer: v.logo.buffer, originalname: v.logo.nome });
        await db.run(
          `INSERT INTO empresa_config (id, nome, rotulo_codigo_interno, emails_alerta, email_financeiro, email_resposta,
             razao_social, cnpj, ie, telefone, endereco, cidade, sigla_ordem, logo, logo_mime, logo_versao)
           VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           ON CONFLICT (id) DO NOTHING`,
          [dados.nome, dados.rotuloCodigoInterno, dados.emailsAlerta.join(','), dados.emailFinanceiro, dados.emailResposta,
            dados.razaoSocial, dados.cnpj, dados.ie, dados.telefone, dados.endereco, dados.cidade, dados.siglaOrdem,
            logoOk?.mime ? v.logo.buffer : null, logoOk?.mime || null, logoOk?.mime ? 1 : 0]
        );
        console.log(`[config] configuração inicial da empresa gravada (${dados.nome}${logoOk?.mime ? ', com logo' : ''}).`);
      }
    }
  }
  await recarregar();
  setInterval(() => recarregar().catch((e) => console.error('Erro ao recarregar config da empresa:', e.message)), 60_000).unref();
};

const obter = () => atual;
// Sigla atual da ordem ("OS" ou "OP") — usar em todo texto que fala da ordem.
const sigla = () => atual.siglaOrdem;
const obterLogo = () => logo;

// Destinatários dos alertas de pedido. Se a tela ainda não foi preenchida, usa EMAIL_TO do
// ambiente, para a produção não parar de receber e-mails no dia da atualização.
const destinatariosAlerta = () => {
  if (atual.emailsAlerta.length) return atual.emailsAlerta;
  return (process.env.EMAIL_TO || '').split(',').map((e) => e.trim()).filter((e) => EMAIL_RE.test(e));
};

// Campos de remetente para o nodemailer. O endereço continua sendo a conta autenticada
// (EMAIL_USER) — o Gmail reescreve o "From" se for outro —, o nome é o da empresa e o
// e-mail configurado vira o "responder para".
const remetente = (prefixo = '') => {
  const nome = `${prefixo}${atual.nome}`.replace(/[\r\n"]/g, ' ').trim();
  const r = { from: { name: nome, address: process.env.EMAIL_USER || '' } };
  if (atual.emailResposta) r.replyTo = atual.emailResposta;
  return r;
};

// ---------- validação ----------
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const emailValido = (e) => typeof e === 'string' && e.length <= 254 && EMAIL_RE.test(e);

const limparTexto = (v) => String(v ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();

const cnpjValido = (v) => {
  const d = v.replace(/\D/g, '');
  if (d.length !== 14 || /^(\d)\1{13}$/.test(d)) return false;
  const dv = (base) => {
    const pesos = base.length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const soma = base.split('').reduce((s, n, i) => s + Number(n) * pesos[i], 0);
    const r = soma % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return dv(d.slice(0, 12)) === Number(d[12]) && dv(d.slice(0, 13)) === Number(d[13]);
};
const formatarCnpj = (v) => v.replace(/\D/g, '').replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');

// Devolve { dados } normalizados ou { erros: { campo: mensagem } }.
const validarCampos = (body = {}) => {
  const erros = {};
  const dados = {};

  const texto = (campo, max, { obrigatorio = false, rotulo }) => {
    const v = limparTexto(body[campo]);
    if (obrigatorio && !v) erros[campo] = `${rotulo} é obrigatório.`;
    else if (v.length > max) erros[campo] = `${rotulo}: no máximo ${max} caracteres.`;
    dados[campo] = v;
  };
  texto('nome', 80, { obrigatorio: true, rotulo: 'Nome da empresa' });
  texto('rotuloCodigoInterno', 30, { rotulo: 'Rótulo do código interno' });
  if (!dados.rotuloCodigoInterno && !erros.rotuloCodigoInterno) dados.rotuloCodigoInterno = PADRAO.rotuloCodigoInterno;
  texto('razaoSocial', 120, { rotulo: 'Razão social' });
  texto('ie', 20, { rotulo: 'Inscrição estadual' });
  texto('endereco', 150, { rotulo: 'Endereço' });
  texto('cidade', 120, { rotulo: 'Cidade' });
  texto('telefone', 20, { rotulo: 'Telefone' });
  if (dados.telefone && !/^[0-9()+\-.\s]+$/.test(dados.telefone)) erros.telefone = 'Telefone: use só números, espaços, ( ) + - .';
  texto('cnpj', 18, { rotulo: 'CNPJ' });
  if (dados.cnpj && !erros.cnpj) {
    if (!cnpjValido(dados.cnpj)) erros.cnpj = 'CNPJ inválido.';
    else dados.cnpj = formatarCnpj(dados.cnpj);
  }

  const siglaOrdem = String(body.siglaOrdem ?? '').trim().toUpperCase();
  if (siglaOrdem && !ORDENS[siglaOrdem]) erros.siglaOrdem = 'Escolha OS ou OP.';
  dados.siglaOrdem = ORDENS[siglaOrdem] ? siglaOrdem : PADRAO.siglaOrdem;

  // E-mails de alerta: aceita string separada por vírgula/ponto e vírgula/espaço ou array.
  const brutos = Array.isArray(body.emailsAlerta) ? body.emailsAlerta : String(body.emailsAlerta ?? '').split(/[,;\s]+/);
  const lista = [...new Set(brutos.map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  const invalidos = lista.filter((e) => !emailValido(e));
  if (invalidos.length) erros.emailsAlerta = `E-mail inválido: ${invalidos.slice(0, 3).join(', ')}`;
  else if (lista.length > MAX_EMAILS_ALERTA) erros.emailsAlerta = `No máximo ${MAX_EMAILS_ALERTA} e-mails de alerta.`;
  dados.emailsAlerta = lista;

  for (const [campo, rotulo] of [['emailFinanceiro', 'E-mail do financeiro'], ['emailResposta', 'E-mail para respostas']]) {
    const v = String(body[campo] ?? '').trim().toLowerCase();
    if (v && !emailValido(v)) erros[campo] = `${rotulo} inválido.`;
    dados[campo] = v;
  }

  return Object.keys(erros).length ? { erros } : { dados };
};

// Confere o tipo pelos primeiros bytes (não confia na extensão nem no mimetype do navegador).
// Devolve { mime } ou { erro }.
const validarLogo = (arquivo) => {
  if (!arquivo || !arquivo.buffer || !arquivo.buffer.length) return { erro: 'Nenhum arquivo enviado.' };
  const buf = arquivo.buffer;
  const ext = (arquivo.originalname || '').toLowerCase().split('.').pop();
  const extPermitidas = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml' };
  if (!extPermitidas[ext]) return { erro: 'Tipo de arquivo não permitido. Envie PNG, JPG ou SVG.' };

  let detectado = null;
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) detectado = 'image/png';
  else if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) detectado = 'image/jpeg';
  else {
    const txt = buf.toString('utf8');
    // Precisa ser texto UTF-8 válido (sem bytes binários) e ter <svg como elemento raiz.
    const semPreambulo = txt.replace(/^﻿/, '').replace(/^\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*/, '');
    if (!txt.includes('�') && !/[\u0000-\u0008\u000E-\u001F]/.test(txt) && /^<svg[\s>]/i.test(semPreambulo)) {
      detectado = 'image/svg+xml';
      const proibidos = [
        [/<script/i, 'script'],
        [/\son[a-z]+\s*=/i, 'atributo de evento (on…)'],
        [/javascript:/i, 'javascript:'],
        [/<foreignObject/i, 'foreignObject'],
        [/<!DOCTYPE|<!ENTITY/i, 'DOCTYPE/ENTITY'],
        [/<(iframe|embed|object|audio|video|image)\b/i, 'elemento externo'],
        [/(?:xlink:)?href\s*=\s*["']\s*(?!#)/i, 'link externo (href)'],
        [/url\(\s*["']?\s*(?!#)/i, 'url() externa'],
        [/@import/i, '@import'],
      ];
      const achado = proibidos.find(([re]) => re.test(txt));
      if (achado) return { erro: `SVG recusado: contém ${achado[1]}. Exporte o logo como SVG simples, PNG ou JPG.` };
    }
  }
  if (!detectado) return { erro: 'O conteúdo do arquivo não é uma imagem PNG, JPG ou SVG válida.' };
  if (detectado !== extPermitidas[ext]) return { erro: `A extensão .${ext} não corresponde ao conteúdo do arquivo (${detectado}).` };
  return { mime: detectado };
};

// ---------- rotas ----------
const respostaAdmin = () => ({ ...atual });
const respostaPublica = () => ({
  nome: atual.nome,
  rotuloCodigoInterno: atual.rotuloCodigoInterno,
  siglaOrdem: atual.siglaOrdem,
  logoVersao: atual.logoVersao,
  logoMime: atual.logoMime,
});

const registrarEmpresaConfig = (app, { exigirAuth }) => {
  const uploadLogo = multer({ storage: multer.memoryStorage(), limits: { fileSize: LOGO_MAX_BYTES, files: 1 } }).single('logo');
  const soAdmin = exigirAuth('admin');

  // Aberta: as telas de login precisam do nome/logo antes de alguém entrar.
  app.get('/config/publico', (req, res) => res.json(respostaPublica()));

  app.get('/config/logo', (req, res) => {
    if (!logo) return res.status(404).json({ message: 'Sem logo configurado.' });
    res.set({
      'Content-Type': logo.mime,
      'X-Content-Type-Options': 'nosniff',
      // Mesmo que um SVG escapasse da validação, aberto direto ele não roda nada.
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Cache-Control': req.query.v ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.send(logo.buf);
  });

  app.get('/config', soAdmin, (req, res) => res.json(respostaAdmin()));

  app.put('/config', soAdmin, async (req, res) => {
    const { dados, erros } = validarCampos(req.body);
    if (erros) return res.status(400).json({ message: 'Confira os campos destacados.', erros });
    try {
      await db.run(
        `INSERT INTO empresa_config (id, nome, rotulo_codigo_interno, emails_alerta, email_financeiro, email_resposta,
           razao_social, cnpj, ie, telefone, endereco, cidade, sigla_ordem, atualizado_em)
         VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
         ON CONFLICT (id) DO UPDATE SET nome = EXCLUDED.nome, rotulo_codigo_interno = EXCLUDED.rotulo_codigo_interno,
           sigla_ordem = EXCLUDED.sigla_ordem,
           emails_alerta = EXCLUDED.emails_alerta, email_financeiro = EXCLUDED.email_financeiro,
           email_resposta = EXCLUDED.email_resposta, razao_social = EXCLUDED.razao_social, cnpj = EXCLUDED.cnpj,
           ie = EXCLUDED.ie, telefone = EXCLUDED.telefone, endereco = EXCLUDED.endereco, cidade = EXCLUDED.cidade,
           atualizado_em = now()`,
        [dados.nome, dados.rotuloCodigoInterno, dados.emailsAlerta.join(','), dados.emailFinanceiro, dados.emailResposta,
          dados.razaoSocial, dados.cnpj, dados.ie, dados.telefone, dados.endereco, dados.cidade, dados.siglaOrdem]
      );
      await recarregar();
      console.log(`[config] empresa atualizada por ${req.usuario.nome || req.usuario.id}`);
      res.json(respostaAdmin());
    } catch (e) {
      console.error('Erro ao salvar config da empresa:', e.message);
      res.status(500).json({ message: 'Erro ao salvar a configuração.' });
    }
  });

  // A verificação de admin vem ANTES do multer: quem não é admin nem chega a enviar o arquivo.
  app.put('/config/logo', soAdmin, (req, res) => {
    uploadLogo(req, res, async (errUpload) => {
      if (errUpload) {
        const msg = errUpload.code === 'LIMIT_FILE_SIZE'
          ? `Arquivo muito grande. O limite é ${LOGO_MAX_BYTES / 1024 / 1024} MB.`
          : 'Envio inválido. Mande um único arquivo no campo "logo".';
        return res.status(errUpload.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ message: msg });
      }
      const { mime, erro } = validarLogo(req.file);
      if (erro) return res.status(400).json({ message: erro });
      try {
        // Garante a linha (com nome padrão) caso o logo seja enviado antes de salvar os campos.
        await db.run(
          `INSERT INTO empresa_config (id, nome, logo, logo_mime, logo_versao, atualizado_em)
           VALUES (1, $1, $2, $3, 1, now())
           ON CONFLICT (id) DO UPDATE SET logo = EXCLUDED.logo, logo_mime = EXCLUDED.logo_mime,
             logo_versao = empresa_config.logo_versao + 1, atualizado_em = now()`,
          [atual.nome, req.file.buffer, mime]
        );
        await recarregar();
        res.json(respostaAdmin());
      } catch (e) {
        console.error('Erro ao salvar logo:', e.message);
        res.status(500).json({ message: 'Erro ao salvar o logo.' });
      }
    });
  });

  app.delete('/config/logo', soAdmin, async (req, res) => {
    try {
      await db.run(
        `UPDATE empresa_config SET logo = NULL, logo_mime = NULL, logo_versao = logo_versao + 1, atualizado_em = now() WHERE id = 1`
      );
      await recarregar();
      res.json(respostaAdmin());
    } catch (e) {
      console.error('Erro ao remover logo:', e.message);
      res.status(500).json({ message: 'Erro ao remover o logo.' });
    }
  });
};

module.exports = {
  iniciar,
  recarregar,
  obter,
  sigla,
  ORDENS,
  obterLogo,
  destinatariosAlerta,
  remetente,
  emailValido,
  validarCampos,
  validarLogo,
  registrarEmpresaConfig,
  PADRAO,
};

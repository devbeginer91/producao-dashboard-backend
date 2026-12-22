// Token de sessão assinado (HMAC-SHA256), sem dependência externa.
//
// Formato: base64url(payload JSON) + "." + base64url(assinatura)
// payload: { tipo: 'admin' | 'pcp' | 'colaborador', id, nome, iat, exp }
//
// Uso:
//   const { gerarToken, exigirAuth } = require('./auth');
//   res.json({ token: gerarToken({ tipo: 'admin', id: 'admin', nome: 'Administrador' }) });
//   app.put('/rota', exigirAuth('admin'), handler);            // só admin
//   app.get('/rota', exigirAuth('admin', 'pcp'), handler);     // admin ou PCP
//   app.get('/rota', exigirAuth(), handler);                   // qualquer usuário logado
// Dentro do handler, req.usuario traz o payload validado.
const crypto = require('crypto');

const SEGREDO = process.env.AUTH_TOKEN_SECRET;
if (!SEGREDO || SEGREDO.length < 32) {
  throw new Error('AUTH_TOKEN_SECRET must be set in the environment (mínimo 32 caracteres)');
}

const TIPOS_VALIDOS = ['admin', 'pcp', 'colaborador'];
const VALIDADE_HORAS = Number(process.env.AUTH_TOKEN_HORAS) || 12;

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const assinar = (dados) => crypto.createHmac('sha256', SEGREDO).update(dados).digest('base64url');

const gerarToken = ({ tipo, id, nome }) => {
  if (!TIPOS_VALIDOS.includes(tipo)) throw new Error(`Tipo de usuário inválido: ${tipo}`);
  const agora = Math.floor(Date.now() / 1000);
  const payload = b64url(JSON.stringify({ tipo, id, nome, iat: agora, exp: agora + VALIDADE_HORAS * 3600 }));
  return `${payload}.${assinar(payload)}`;
};

// Devolve o payload se o token for válido e não estiver vencido; senão, null.
const verificarToken = (token) => {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const partes = token.split('.');
  if (partes.length !== 2) return null;
  const [payload, assinatura] = partes;
  const esperada = Buffer.from(assinar(payload));
  const recebida = Buffer.from(assinatura);
  if (esperada.length !== recebida.length || !crypto.timingSafeEqual(esperada, recebida)) return null;
  try {
    const dados = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!TIPOS_VALIDOS.includes(dados.tipo)) return null;
    if (typeof dados.exp !== 'number' || dados.exp < Math.floor(Date.now() / 1000)) return null;
    return dados;
  } catch {
    return null;
  }
};

const extrairToken = (req) => {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
};

// Middleware: sem tipos = qualquer usuário logado; com tipos = só esses.
// 401 = não logado / token inválido ou vencido; 403 = logado mas sem permissão.
const exigirAuth = (...tipos) => (req, res, next) => {
  const usuario = verificarToken(extrairToken(req));
  if (!usuario) return res.status(401).json({ message: 'Sessão inválida ou expirada. Entre novamente.' });
  if (tipos.length && !tipos.includes(usuario.tipo)) {
    const msg = tipos.length === 1 && tipos[0] === 'admin'
      ? 'Acesso permitido só para administrador.'
      : 'Você não tem permissão para esta ação.';
    return res.status(403).json({ message: msg });
  }
  req.usuario = usuario;
  next();
};

module.exports = { gerarToken, verificarToken, exigirAuth };

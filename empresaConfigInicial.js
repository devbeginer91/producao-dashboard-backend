// Valores gravados UMA vez em empresa_config, na primeira subida depois da atualização
// (tabela vazia). São os dados que antes ficavam fixos no código, para nada mudar no dia
// do deploy. Depois disso, quem manda é a tela Configurações — editar aqui não tem efeito.
const fs = require('fs');
const path = require('path');

const ARQUIVO_LOGO = path.join(__dirname, 'assets', 'logo-dca.jpg');

module.exports = () => {
  let logo = null;
  try {
    logo = { buffer: fs.readFileSync(ARQUIVO_LOGO), nome: 'logo-dca.jpg' };
  } catch (e) {
    console.error('Logo inicial não encontrado:', e.message);
  }
  return {
    nome: 'DCA Chicotes Elétricos',
    rotuloCodigoInterno: 'Código interno',
    siglaOrdem: 'OS',
    // Mesmo destino que os alertas tinham antes (EMAIL_TO ou o endereço fixo de antes).
    emailsAlerta: process.env.EMAIL_TO || 'danielalves@dcachicoteseletricos.com.br',
    emailFinanceiro: '',
    emailResposta: 'dca@dcachicoteseletricos.com.br',
    razaoSocial: 'DCA CHICOTES AUTOMOTIVOS E ELETRONICOS LTDA',
    cnpj: '28.192.838/0001-43',
    ie: '029/0634784',
    telefone: '(54) 3222-9663',
    endereco: 'Rua Antonio Rigotto, 1195 - Esplanada',
    cidade: 'CEP 95096-140 - Caxias do Sul - RS',
    logo,
  };
};

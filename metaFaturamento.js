// Meta de faturamento mensal (tela principal do admin).
// Uma linha por mês em que a meta foi definida/alterada. A meta de um mês é a última definida
// até ele: definir R$ 300 mil em 2026-12 vale pra dezembro e pros meses seguintes, até mudar de
// novo — e os meses anteriores continuam com a meta que tinham (os que nunca tiveram meta usam a
// primeira definida).
const MES = /^\d{4}-(0[1-9]|1[0-2])$/;

const inicializarTabelaMetas = (db) =>
  db.run(`
    CREATE TABLE IF NOT EXISTS metas_faturamento (
      mes TEXT PRIMARY KEY,
      valor NUMERIC(14, 2) NOT NULL,
      atualizado_em TEXT NOT NULL,
      atualizado_por TEXT
    )
  `);

const metaDoMes = (metas, mes) => {
  let atual = null;
  for (const m of metas) if (m.mes <= mes) atual = m;
  // Mês anterior à primeira meta usa a primeira — assim, ao definir a meta pela 1ª vez, o
  // gráfico já mostra como os últimos meses ficaram em relação a ela.
  return atual || metas[0] || null;
};

const registrarMetaFaturamento = (app, { db, formatDateToLocalISO }) => {
  inicializarTabelaMetas(db).catch((e) => console.error('Erro ao criar tabela de metas:', e.message));

  // GET /financeiro/metas?meses=2026-08,2026-09,... -> [{ mes, valor }] (valor null = sem meta)
  app.get('/financeiro/metas', async (req, res) => {
    try {
      const meses = String(req.query.meses || '').split(',').map((m) => m.trim()).filter((m) => MES.test(m));
      const metas = await db.all('SELECT mes, valor FROM metas_faturamento ORDER BY mes');
      res.json(meses.map((mes) => {
        const m = metaDoMes(metas, mes);
        return { mes, valor: m ? Number(m.valor) : null };
      }));
    } catch (error) {
      console.error('Erro ao buscar metas:', error.message);
      res.status(500).json({ message: 'Erro ao buscar metas', error: error.message });
    }
  });

  // GET /financeiro/metas/progresso?meses=2026-08,... -> [{ mes, pct }] (pct null = sem meta)
  // Só o PERCENTUAL da meta atingido, sem valores em R$ — é o que o PCP vê na tela dele.
  app.get('/financeiro/metas/progresso', async (req, res) => {
    try {
      const meses = String(req.query.meses || '').split(',').map((m) => m.trim()).filter((m) => MES.test(m)).sort();
      if (meses.length === 0) return res.json([]);
      const metas = await db.all('SELECT mes, valor FROM metas_faturamento ORDER BY mes');
      const linhas = await db.all(
        'SELECT dataFaturamento, valorFaturado FROM historico_faturamentos WHERE dataFaturamento >= $1',
        [`${meses[0]}-01`]
      );
      const porMes = {};
      for (const l of linhas) {
        const mes = String(l.datafaturamento ?? l.dataFaturamento).slice(0, 7);
        porMes[mes] = (porMes[mes] || 0) + Number(l.valorfaturado ?? l.valorFaturado ?? 0);
      }
      res.json(meses.map((mes) => {
        const m = metaDoMes(metas, mes);
        return { mes, pct: m && Number(m.valor) > 0 ? Math.round(((porMes[mes] || 0) / Number(m.valor)) * 1000) / 10 : null };
      }));
    } catch (error) {
      console.error('Erro ao calcular progresso da meta:', error.message);
      res.status(500).json({ message: 'Erro ao calcular progresso da meta', error: error.message });
    }
  });

  // PUT /financeiro/meta { mes: '2026-12', valor: 300000, usuario } -> vale desse mês em diante
  app.put('/financeiro/meta', async (req, res) => {
    const mes = String(req.body?.mes || '');
    const valor = Number(req.body?.valor);
    if (!MES.test(mes)) return res.status(400).json({ message: 'Mês inválido (use AAAA-MM).' });
    if (!Number.isFinite(valor) || valor <= 0) return res.status(400).json({ message: 'Informe um valor de meta maior que zero.' });
    try {
      await db.run(
        `INSERT INTO metas_faturamento (mes, valor, atualizado_em, atualizado_por) VALUES ($1, $2, $3, $4)
         ON CONFLICT (mes) DO UPDATE SET valor = EXCLUDED.valor, atualizado_em = EXCLUDED.atualizado_em, atualizado_por = EXCLUDED.atualizado_por`,
        [mes, Math.round(valor * 100) / 100, formatDateToLocalISO(new Date(), 'meta-faturamento'), req.body?.usuario || null]
      );
      res.json({ mes, valor: Math.round(valor * 100) / 100 });
    } catch (error) {
      console.error('Erro ao salvar meta:', error.message);
      res.status(500).json({ message: 'Erro ao salvar meta', error: error.message });
    }
  });
};

module.exports = { registrarMetaFaturamento, inicializarTabelaMetas, metaDoMes };

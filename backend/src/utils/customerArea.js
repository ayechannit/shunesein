// Customer area filter (migration 039): ?division_id / ?city_id / ?township_id,
// most specific one wins. Matches on the customer's CURRENT township (client
// decision 2026-11-30). `column` is the customer id column to filter and
// `firstIndex` the $n number its parameter gets. Returns { sql, params }.
const customerAreaFilter = (query, column, firstIndex) => {
  const pick = (raw) => {
    const value = Number(raw);
    return raw && Number.isInteger(value) && value > 0 ? value : null;
  };
  const township = pick(query.township_id);
  const city = pick(query.city_id);
  const division = pick(query.division_id);
  let condition = null;
  let value = null;
  if (township) { condition = 'c.township_id'; value = township; }
  else if (city) { condition = 't.city_id'; value = city; }
  else if (division) { condition = 'ci.division_id'; value = division; }
  if (!condition) return { sql: '', params: [] };
  return {
    sql: ` AND ${column} IN (SELECT c.id FROM customers c
             JOIN townships t ON t.id = c.township_id
             JOIN cities ci ON ci.id = t.city_id
             WHERE ${condition} = $${firstIndex})`,
    params: [value],
  };
};

module.exports = { customerAreaFilter };

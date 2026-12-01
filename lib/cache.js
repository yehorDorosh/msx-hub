// Простой кэш в памяти: результат функции хранится ttlMs миллисекунд.
// Если обновить не удалось, отдаём устаревшее значение, чтобы ТВ не остался без списка.
const store = new Map();

async function cached(key, ttlMs, fn) {
  const hit = store.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  try {
    const value = await fn();
    store.set(key, { value, expires: Date.now() + ttlMs });
    return value;
  } catch (err) {
    if (hit) return hit.value;
    throw err;
  }
}

module.exports = { cached };

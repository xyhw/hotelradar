// 价格波动采用日内最高/最低价幅度；缺失价格不当作 0 元，单样本不宣称全天平价。
export function priceFluctuation(prices) {
  const valid = prices.filter((p) => p != null && Number.isFinite(Number(p)) && Number(p) > 0).map(Number);
  if (valid.length < 2) return '样本不足';
  const low = Math.min(...valid);
  return `价格波动 ${Math.round((Math.max(...valid) - low) / low * 1000) / 10}%`;
}

export function priceChange(current, previous) {
  if (!(current > 0) || !(previous > 0)) return '暂无可比价格';
  const diff = Math.round((current - previous) * 100) / 100;
  return diff === 0 ? '较上次持平' : `较上次 ${diff > 0 ? '+' : '-'}¥${Math.abs(diff)}`;
}

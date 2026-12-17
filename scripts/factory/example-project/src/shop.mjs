export function cartTotal(pricesInCents) {
  return pricesInCents.reduce((total, price) => total + price, 0);
}

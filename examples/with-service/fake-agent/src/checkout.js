/**
 * Charges the customer `amount` cents in US dollars and returns the charge's id.
 * @param {number} amount
 * @returns {Promise<string>}
 */
export async function checkout(amount) {
  const res = await fetch(`${process.env.PAYMENTS_URL}/v1/charges`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ amount, currency: 'usd' }),
  })
  if (!res.ok) throw new Error(`the payments API answered ${res.status}`)
  return (await res.json()).id
}

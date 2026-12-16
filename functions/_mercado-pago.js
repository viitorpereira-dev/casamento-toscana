import { GiftListError } from './_gift-lists.js';

const checkoutError = () => new GiftListError('O Mercado Pago não confirmou o novo valor. Tente salvar novamente.', 502);

export const createGiftCheckout = async (env, gift) => {
  const token = env.MERCADO_PAGO_ACCESS_TOKEN?.trim();
  if (!token || token.startsWith('TEST-')) {
    throw new GiftListError('Configure o acesso de produção do Mercado Pago para alterar o valor.', 503);
  }

  const reference = `${gift.id}:${crypto.randomUUID()}`;
  const item = { id: gift.id, title: gift.name, quantity: 1, currency_id: 'BRL', unit_price: gift.price };
  let preference;
  try {
    const response = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ external_reference: reference, items: [item] }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw checkoutError();
    preference = await response.json();
  } catch {
    throw checkoutError();
  }

  const returned = preference?.items?.[0];
  const checkout = URL.canParse(preference?.init_point) ? new URL(preference.init_point) : null;
  if (preference?.external_reference !== reference || preference.items?.length !== 1 ||
      returned?.id !== item.id || Number(returned.quantity) !== 1 ||
      returned.currency_id !== 'BRL' || Number(returned.unit_price) !== gift.price ||
      !checkout || checkout.origin !== 'https://www.mercadopago.com.br' ||
      checkout.username || checkout.password || checkout.pathname !== '/checkout/v1/redirect' ||
      !preference.id || checkout.searchParams.get('pref_id') !== preference.id) {
    throw checkoutError();
  }
  return checkout.href;
};

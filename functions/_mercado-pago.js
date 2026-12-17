import { GiftListError } from './_gift-lists.js';

const authErrors = new Set(['invalid_access_token', 'invalid_token', 'invalid_caller_id', 'unauthorized', 'forbidden']);
const accountErrors = new Set(['collector_does_not_comply_with_current_regulation', 'invalid_collector_id']);

const logCheckoutFailure = (stage, details = {}) => {
  console.warn('mercado_pago_checkout_failed', { stage, ...details });
};

const rejectedCheckout = (status, body) => {
  const codes = [body?.error, body?.code, body?.message];
  if (codes.some((code) => accountErrors.has(code))) {
    logCheckoutFailure('collector', { status });
    return new GiftListError('O Mercado Pago informou uma pendência na conta recebedora. Confira a situação da conta antes de alterar o valor.', 502);
  }
  if (status === 401 || status === 403 || codes.some((code) => authErrors.has(code))) {
    logCheckoutFailure('credentials', { status });
    return new GiftListError('O Mercado Pago recusou a credencial. Confira se MERCADO_PAGO_ACCESS_TOKEN contém o Access Token de produção da aplicação Checkout Pro no Cloudflare Pages.', 502);
  }
  logCheckoutFailure('rejected', { status });
  return new GiftListError(`O Mercado Pago rejeitou a criação do checkout (HTTP ${status}). O preço anterior foi mantido.`, 502);
};

export const createGiftCheckout = async (env, gift) => {
  const token = env.MERCADO_PAGO_ACCESS_TOKEN?.trim().replace(/^Bearer\s+/i, '');
  if (!token || token.startsWith('TEST-')) {
    throw new GiftListError('Configure o acesso de produção do Mercado Pago para alterar o valor.', 503);
  }

  const reference = `${gift.id}:${crypto.randomUUID()}`;
  const item = { id: gift.id, title: gift.name, quantity: 1, currency_id: 'BRL', unit_price: gift.price };
  let response, preference;
  try {
    response = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ external_reference: reference, items: [item] }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    preference = await response.json().catch((error) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
  } catch (error) {
    const timedOut = ['TimeoutError', 'AbortError'].includes(error?.name);
    logCheckoutFailure(timedOut ? 'timeout' : 'connection');
    throw new GiftListError(timedOut
      ? 'O Mercado Pago demorou para responder. Tente salvar novamente.'
      : 'O painel não conseguiu se conectar ao Mercado Pago. Tente salvar novamente.', 502);
  }
  if (!response.ok) throw rejectedCheckout(response.status, preference);

  const returned = preference?.items?.[0];
  const checkout = URL.canParse(preference?.init_point) ? new URL(preference.init_point) : null;
  if (preference?.external_reference !== reference || preference.items?.length !== 1 ||
      returned?.id !== item.id || Number(returned.quantity) !== 1 ||
      returned.currency_id !== 'BRL' || Number(returned.unit_price) !== gift.price) {
    logCheckoutFailure('item_verification', { status: response.status });
    throw new GiftListError('A resposta do Mercado Pago não confirmou o presente e o valor solicitados. O preço anterior foi mantido.', 502);
  }
  if (!checkout || checkout.origin !== 'https://www.mercadopago.com.br' ||
      checkout.username || checkout.password || checkout.pathname !== '/checkout/v1/redirect' ||
      !preference.id || checkout.searchParams.get('pref_id') !== preference.id) {
    logCheckoutFailure('checkout_url_verification', { status: response.status });
    throw new GiftListError('O Mercado Pago retornou um link de checkout inesperado. O preço anterior foi mantido.', 502);
  }
  return checkout.href;
};

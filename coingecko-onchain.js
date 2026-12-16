'use strict';

const PUBLIC_API_BASE_URL = 'https://api.coingecko.com/api/v3';
const PRO_API_BASE_URL = 'https://pro-api.coingecko.com/api/v3';
const GECKOTERMINAL_API_BASE_URL = 'https://api.geckoterminal.com/api/v2';
const ONCHAIN_TIMEOUT_MS = 10000;

class CoinGeckoOnchainError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'CoinGeckoOnchainError';
    this.status = status;
  }
}

function isLikelyContractAddress(value) {
  if (typeof value !== 'string') return false;

  const address = value.trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(address)) return true;

  // Reject URLs, whitespace, EVM transaction hashes (66-char 0x...), and multi-hyphen CoinGecko slugs.
  if (address.includes('://')) return false;
  if (/^0x[a-fA-F0-9]{64}$/.test(address)) return false;
  if (/^[a-z]+(-[a-z0-9]+){2,}$/.test(address)) return false;

  // Non-EVM addresses (Solana base58, Sui/Move coin types, TON, Cosmos, etc.).
  return /^[A-Za-z0-9:_.-]{32,128}$/.test(address);
}

function getApiConfig(keys = {}, env = process.env) {
  const proApiKey = env.COINGECKO_PRO_API_KEY || keys.coingeckoPro;
  if (proApiKey) {
    return {
      baseUrl: PRO_API_BASE_URL,
      headers: { 'x-cg-pro-api-key': proApiKey }
    };
  }

  const demoApiKey = env.COINGECKO_API_KEY || keys.coingecko || keys.coingeckoDemo;
  if (demoApiKey) {
    return {
      baseUrl: PUBLIC_API_BASE_URL,
      headers: { 'x-cg-demo-api-key': demoApiKey }
    };
  }

  return getKeylessApiConfig();
}

function getKeylessApiConfig() {
  return {
    baseUrl: GECKOTERMINAL_API_BASE_URL,
    headers: {}
  };
}

function getOnchainPath(apiConfig, path) {
  return apiConfig.baseUrl === GECKOTERMINAL_API_BASE_URL ? path : `/onchain${path}`;
}

async function requestJson(path, apiConfig, fetchImpl) {
  let response;
  try {
    const init = {
      headers: {
        accept: 'application/json',
        ...apiConfig.headers
      }
    };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(ONCHAIN_TIMEOUT_MS);
    }
    response = await fetchImpl(apiConfig.baseUrl + path, init);
  }
  catch {
    throw new CoinGeckoOnchainError('CoinGecko could not be reached. Please try again shortly.');
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new CoinGeckoOnchainError('CoinGecko onchain lookup requires a valid Demo or Pro API key.', response.status);
    }
    if (response.status === 429) {
      throw new CoinGeckoOnchainError('CoinGecko is rate limiting requests. Please try again shortly.', response.status);
    }
    if (response.status === 404) {
      throw new CoinGeckoOnchainError('No onchain token was found for that contract address.', response.status);
    }
    throw new CoinGeckoOnchainError(`CoinGecko returned an unexpected error (${response.status}).`, response.status);
  }

  try {
    return await response.json();
  }
  catch {
    throw new CoinGeckoOnchainError('CoinGecko returned an invalid response.');
  }
}

function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function getTokenAndNetwork(searchResult, contractAddress, requestedNetwork) {
  if (!searchResult || typeof searchResult !== 'object') return null;
  const normalize = address => typeof address === 'string' && /^0x[\da-f]{40}$/i.test(address) ? address.toLowerCase() : address;
  const normalizedAddress = normalize(contractAddress);
  const included = Array.isArray(searchResult.included) ? searchResult.included : [];
  const tokens = included.filter(item =>
    item && item.type === 'token' && typeof item.attributes?.address === 'string' &&
    normalize(item.attributes.address) === normalizedAddress
  );

  if (tokens.length === 0) return null;

  const pools = Array.isArray(searchResult.data) ? searchResult.data : [];
  const candidates = [];
  for (const token of tokens) {
    for (const pool of pools) {
      if (!pool || typeof pool !== 'object') continue;
      const relationships = pool.relationships || {};
      const isTokenInPool = relationships.base_token?.data?.id === token.id ||
        relationships.quote_token?.data?.id === token.id;
      if (!isTokenInPool) continue;

      let network = relationships.network?.data?.id || '';
      if (!network && typeof token.id === 'string' && typeof token.attributes?.address === 'string') {
        const suffix = '_' + token.attributes.address;
        if (token.id.endsWith(suffix) && token.id.length > suffix.length) {
          network = token.id.slice(0, -suffix.length);
        }
      }
      if (!network || (requestedNetwork && network !== requestedNetwork)) continue;

      candidates.push({
        network: network,
        token: token,
        reserve: toFiniteNumber(pool.attributes?.reserve_in_usd) || 0
      });
    }
  }

  candidates.sort((a, b) => b.reserve - a.reserve);
  return candidates[0] || null;
}

async function lookupWithApiConfig(contractAddress, apiConfig, fetchImpl, network) {
  const encodedAddress = encodeURIComponent(contractAddress);
  const searchResult = await requestJson(
    getOnchainPath(apiConfig, `/search/pools?query=${encodedAddress}&include=base_token%2Cquote_token`),
    apiConfig,
    fetchImpl
  );
  const match = getTokenAndNetwork(searchResult, contractAddress, network);
  if (!match) {
    throw new CoinGeckoOnchainError('No active CoinGecko onchain pool was found for that contract address.', 404);
  }

  const tokenResult = await requestJson(
    getOnchainPath(apiConfig, `/networks/${encodeURIComponent(match.network)}/tokens/${encodedAddress}?include=top_pools`),
    apiConfig,
    fetchImpl
  );
  const attributes = tokenResult?.data?.attributes;
  const priceUsd = toFiniteNumber(attributes?.price_usd);
  if (!attributes || priceUsd === null || priceUsd <= 0) {
    throw new CoinGeckoOnchainError('CoinGecko found the token, but no current price is available.');
  }

  const included = Array.isArray(tokenResult.included) ? tokenResult.included : [];
  const topPoolId = tokenResult.data?.relationships?.top_pools?.data?.[0]?.id;
  const topPool = (topPoolId && included.find(item => item && item.type === 'pool' && item.id === topPoolId)) ||
    included.find(item => item && item.type === 'pool');
  return {
    address: attributes.address || contractAddress,
    name: attributes.name || match.token.attributes?.name || 'Unknown token',
    symbol: attributes.symbol || match.token.attributes?.symbol || 'TOKEN',
    network: match.network,
    priceUsd,
    priceChange24h: toFiniteNumber(topPool?.attributes?.price_change_percentage?.h24),
    marketCapUsd: toFiniteNumber(attributes.market_cap_usd),
    volume24hUsd: toFiniteNumber(attributes.volume_usd?.h24)
  };
}

async function lookupOnchainToken(contractAddress, options = {}) {
  if (!isLikelyContractAddress(contractAddress)) {
    throw new CoinGeckoOnchainError('That does not look like a valid token contract address.');
  }

  // isLikelyContractAddress validates the trimmed value, so trim here too. Otherwise a padded
  // address passes validation and is then sent with %20 escapes, which can never match a token
  // and surfaces a misleading "no pool found" error.
  contractAddress = contractAddress.trim();

  const fetchImpl = options.fetchImpl || global.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new CoinGeckoOnchainError('This Node.js version does not provide fetch support.');
  }

  const apiConfig = options.apiConfig || getApiConfig(options.keys);
  try {
    return await lookupWithApiConfig(contractAddress, apiConfig, fetchImpl, options.network);
  }
  catch (err) {
    const canUseKeylessFallback = (err.status === 401 || err.status === 403) &&
      apiConfig.baseUrl !== GECKOTERMINAL_API_BASE_URL;
    if (canUseKeylessFallback) {
      return lookupWithApiConfig(contractAddress, getKeylessApiConfig(), fetchImpl, options.network);
    }
    throw err;
  }
}

module.exports = {
  CoinGeckoOnchainError,
  getApiConfig,
  isLikelyContractAddress,
  lookupOnchainToken
};

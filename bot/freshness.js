function matchesHead(quoted, head, observedHead = 0) {
  return Boolean(quoted?.hash && head && quoted.number >= observedHead &&
    quoted.number === head.number && quoted.hash === head.hash);
}

function recentMainnetHeader(header, nowMs = Date.now()) {
  if (!Number.isInteger(header?.timestamp)) return false;
  const ageMs = nowMs - header.timestamp * 1000;
  return ageMs >= -5000 && ageMs <= 30000;
}

async function simulateWhileFresh({ provider, quoted, simulate }) {
  if (!matchesHead(quoted, await provider.getBlock("latest")) || !recentMainnetHeader(quoted)) {
    return { outcome: null, fresh: false };
  }
  const outcome = await simulate();
  return { outcome, fresh: matchesHead(quoted, await provider.getBlock("latest")) && recentMainnetHeader(quoted) };
}

class SupersededQuote extends Error {
  constructor(block) {
    super(`A newer head superseded quote block ${block}.`);
  }
}

module.exports = { matchesHead, recentMainnetHeader, simulateWhileFresh, SupersededQuote };

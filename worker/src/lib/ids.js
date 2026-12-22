const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * 응답의 "_id"로 쓰는 24자 16진수. MongoDB ObjectId와 같은 모양(앞 4바이트 = 만든 시각 초)이라
 * 옮겨 온 줄의 _id와 섞여도 FE가 구분할 필요가 없다.
 */
export const newOid = (now = Date.now()) => {
  const seconds = Math.floor(now / 1000).toString(16).padStart(8, "0");
  return seconds + hex(crypto.getRandomValues(new Uint8Array(8)));
};

/** 한 요청에서 _id를 여러 개 만들 때(칸별 집계처럼 수백 개). 앞 18자를 한 번만 만들고 끝 6자만 센다. */
export const oidSequence = (now = Date.now()) => {
  const head = Math.floor(now / 1000).toString(16).padStart(8, "0") + hex(crypto.getRandomValues(new Uint8Array(5)));
  let counter = crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffff;
  return () => {
    counter = (counter + 1) & 0xffffff;
    return head + counter.toString(16).padStart(6, "0");
  };
};

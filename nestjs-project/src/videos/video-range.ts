export function isUnsatisfiableSingleByteRange(
  rangeHeader: string | undefined,
  sizeBytes: number,
): boolean {
  if (!rangeHeader) {
    return false;
  }

  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return false;
  }

  const [, firstByte, lastByte] = match;
  if (firstByte === '' && lastByte === '') {
    return false;
  }

  if (firstByte === '') {
    return normalizeDecimal(lastByte) === '0';
  }

  if (lastByte !== '' && compareDecimals(lastByte, firstByte) < 0) {
    return false;
  }

  return compareDecimals(firstByte, String(sizeBytes)) >= 0;
}

function normalizeDecimal(value: string): string {
  return value.replace(/^0+(?=\d)/, '');
}

function compareDecimals(left: string, right: string): number {
  const normalizedLeft = normalizeDecimal(left);
  const normalizedRight = normalizeDecimal(right);

  if (normalizedLeft.length !== normalizedRight.length) {
    return normalizedLeft.length < normalizedRight.length ? -1 : 1;
  }

  if (normalizedLeft === normalizedRight) {
    return 0;
  }
  return normalizedLeft < normalizedRight ? -1 : 1;
}

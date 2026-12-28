import { isUnsatisfiableSingleByteRange } from './video-range';

describe('isUnsatisfiableSingleByteRange', () => {
  it.each([
    ['bytes=4096-', true],
    ['bytes=4096-5000', true],
    ['bytes=-0', true],
    ['bytes=0004096-', true],
    ['bytes=0-4095', false],
    ['bytes=4095-', false],
    ['bytes=-4096', false],
    ['bytes=10-5', false],
    ['bytes=', false],
    ['items=4096-', false],
    ['bytes=1-2,4-5', false],
    ['bytes =4096-', false],
  ])('classifies %s as unsatisfiable=%s', (rangeHeader, expected) => {
    expect(isUnsatisfiableSingleByteRange(rangeHeader, 4096)).toBe(expected);
  });

  it('does not convert an arbitrarily large valid byte position to an imprecise number', () => {
    expect(
      isUnsatisfiableSingleByteRange(`bytes=${'9'.repeat(500)}-`, 4096),
    ).toBe(true);
  });

  it('ignores an absent header', () => {
    expect(isUnsatisfiableSingleByteRange(undefined, 4096)).toBe(false);
  });
});

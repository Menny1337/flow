import assert from 'node:assert/strict';

const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const VLQ_MAP = new Map([...VLQ_CHARS].map((ch, i) => [ch, i]));

function decodeVlqSegment(segment) {
  const values = [];
  let i = 0;
  while (i < segment.length) {
    let result = 0;
    let shift = 0;
    let cont = true;
    while (cont) {
      assert.ok(i < segment.length, `Truncated VLQ segment: ${segment}`);
      const digit = VLQ_MAP.get(segment[i++]);
      assert.notEqual(digit, undefined, `Invalid Base64 VLQ char in: ${segment}`);
      cont = (digit & 32) !== 0;
      result += (digit & 31) << shift;
      shift += 5;
    }
    const neg = (result & 1) === 1;
    const magnitude = result >> 1;
    values.push(neg ? -magnitude : magnitude);
  }
  return values;
}

export function decodeSourceMapV3(map) {
  assert.equal(map.version, 3);
  assert.ok(Array.isArray(map.sources) && map.sources.length > 0, 'sources must be non-empty array');
  assert.ok(
    Array.isArray(map.sourcesContent) && map.sourcesContent.length === map.sources.length,
    'sourcesContent must match sources length',
  );
  assert.ok(Array.isArray(map.names), 'names must be an array');
  assert.equal(typeof map.mappings, 'string');
  assert.ok(map.mappings.length > 0, 'mappings must be non-empty');

  const decoded = [];
  const lineCounts = map.sourcesContent.map((content, i) => {
    assert.equal(typeof content, 'string', `Missing sourcesContent for ${map.sources[i]}`);
    return content.split(/\r\n|[\r\n\u2028\u2029]/).length;
  });
  let srcIdx = 0;
  let origLine = 0;
  let origCol = 0;
  let nameIdx = 0;
  const lines = map.mappings.split(';');
  for (let genLine = 0; genLine < lines.length; genLine++) {
    const line = lines[genLine];
    if (!line) continue;
    let genCol = 0;
    for (const seg of line.split(',')) {
      if (!seg) continue;
      const fields = decodeVlqSegment(seg);
      assert.ok(
        fields.length === 1 || fields.length === 4 || fields.length === 5,
        `Unexpected VLQ field count ${fields.length} in "${seg}"`,
      );
      genCol += fields[0];
      assert.ok(genCol >= 0, `Negative genCol ${genCol}`);
      if (fields.length >= 4) {
        srcIdx += fields[1];
        origLine += fields[2];
        origCol += fields[3];
        assert.ok(srcIdx >= 0 && srcIdx < map.sources.length, `Invalid srcIdx ${srcIdx}`);
        assert.ok(origLine >= 0, `Negative origLine ${origLine}`);
        assert.ok(origCol >= 0, `Negative origCol ${origCol}`);
        assert.ok(
          origLine < lineCounts[srcIdx],
          `origLine ${origLine} out of range for ${map.sources[srcIdx]} (${lineCounts[srcIdx]} lines)`,
        );
        const entry = { genLine, genCol, srcIdx, origLine, origCol, fieldCount: fields.length };
        if (fields.length === 5) {
          nameIdx += fields[4];
          assert.ok(nameIdx >= 0 && nameIdx < map.names.length, `Invalid nameIdx ${nameIdx}`);
          entry.nameIdx = nameIdx;
          entry.name = map.names[nameIdx];
        }
        decoded.push(entry);
      }
    }
  }
  return decoded;
}

import { describe, expect, it } from 'vitest';
import {
  createInitialCheckpointProofBundle,
  parseInitialCheckpointProofBundle,
  serializeInitialCheckpointProofBundle,
} from './initial-checkpoint-proof-bundle';
import {
  entryBlock,
  makeInitialCheckpointProofBundleFixture as fixture,
} from './initial-checkpoint-proof-bundle.test-support';

describe('initial checkpoint proof bundle', () => {
  it('records exactly the blocks used by full offline proof verification', async () => {
    const { proof, blocks } = await fixture();
    const bundle = await createInitialCheckpointProofBundle(proof, {
      get: (cid) => Promise.resolve(blocks.get(cid) ?? null),
    });
    const parsed = await parseInitialCheckpointProofBundle(
      JSON.parse(serializeInitialCheckpointProofBundle(bundle)),
    );

    expect(parsed.proof).toEqual(proof);
    expect([...parsed.blocks.keys()].sort()).toEqual([...blocks.keys()].sort());
  });

  it('rejects missing, altered, duplicate, and unreferenced packaged blocks', async () => {
    const { proof, blocks } = await fixture();
    const bundle = await createInitialCheckpointProofBundle(proof, {
      get: (cid) => Promise.resolve(blocks.get(cid) ?? null),
    });
    const missing = { ...bundle, blocks: bundle.blocks.slice(1) };
    await expect(parseInitialCheckpointProofBundle(missing)).rejects.toThrow(/missing/u);

    const altered = {
      ...bundle,
      blocks: bundle.blocks.map((block, index) =>
        index === 0 ? { ...block, bytesBase64: Buffer.from('altered').toString('base64') } : block,
      ),
    };
    await expect(parseInitialCheckpointProofBundle(altered)).rejects.toThrow(/CID/u);

    const duplicate = { ...bundle, blocks: [...bundle.blocks, bundle.blocks[0]!] };
    await expect(parseInitialCheckpointProofBundle(duplicate)).rejects.toThrow(/duplicate/u);

    const extra = entryBlock('not-referenced');
    const unreferenced = {
      ...bundle,
      blocks: [
        ...bundle.blocks,
        { cid: extra.cid, bytesBase64: Buffer.from(extra.bytes).toString('base64') },
      ],
    };
    await expect(parseInitialCheckpointProofBundle(unreferenced)).rejects.toThrow(/unreferenced/u);
  });
});

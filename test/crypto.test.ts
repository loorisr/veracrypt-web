import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Aes256Encryptor } from '../src/core/aes.ts';
import { crc32 } from '../src/core/crc32.ts';
import { argon2Params, pbkdf2Iterations } from '../src/core/kdf.ts';
import { XtsDecryptor } from '../src/core/xts.ts';
import { newArgon2 } from './helpers.ts';

const hex = (text: string) => new Uint8Array(Buffer.from(text.replace(/\s/g, ''), 'hex'));
const toHex = (data: Uint8Array) => Buffer.from(data).toString('hex');

test('CRC-32', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});

test('AES-256 : vecteur FIPS-197 (annexe C.3)', () => {
  const block = hex('00112233445566778899aabbccddeeff');
  new Aes256Encryptor(hex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f')).encrypt(new Uint32Array(block.buffer));
  assert.equal(toHex(block), '8ea2b7ca516745bfeafc49904b496089');
});

test('AES-256 : identique à OpenSSL sur des clés aléatoires', () => {
  for (let i = 0; i < 200; i++) {
    const key = randomBytes(32);
    const block = new Uint8Array(randomBytes(16));
    const expected = createCipheriv('aes-256-ecb', key, null).setAutoPadding(false).update(block);
    new Aes256Encryptor(key).encrypt(new Uint32Array(block.buffer));
    assert.equal(toHex(block), toHex(expected));
  }
});

test('AES-256-XTS : identique à OpenSSL, y compris au-delà de 2^32 unités', async () => {
  const key = new Uint8Array(randomBytes(64));
  const xts = await XtsDecryptor.create(key);
  for (const [firstUnit, length] of [[0, 448], [0, 512], [256, 5 * 512], [2 ** 32 - 2, 4 * 512], [2 ** 40 + 3, 3 * 512]] as const) {
    const plain = randomBytes(length);
    const encrypted: Buffer[] = [];
    for (let offset = 0; offset < length; offset += 512) {
      const iv = Buffer.alloc(16);
      iv.writeBigUInt64LE(BigInt(firstUnit + offset / 512));
      encrypted.push(createCipheriv('aes-256-xts', key, iv).update(plain.subarray(offset, offset + 512)));
    }
    assert.equal(toHex(await xts.decrypt(Buffer.concat(encrypted), firstUnit)), toHex(plain), `unité ${firstUnit}`);
  }
});

// Valeurs calculées avec l'implémentation de référence (argon2-cffi).
test('Argon2id : identique à l’implémentation de référence', async () => {
  const argon2 = newArgon2();
  const text = (value: string) => new TextEncoder().encode(value);
  const salt = Uint8Array.from({ length: 64 }, (_, i) => i);
  const derive = async (password: string, s: Uint8Array, iterations: number, memoryKiB: number, length: number) =>
    toHex(await argon2.derive(text(password), s, { iterations, memoryKiB }, length));

  assert.equal(await derive('password', text('somesalt'), 2, 65536, 32), '09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7');
  // Après le calcul précédent, la mémoire est réutilisée : le résultat ne doit pas en dépendre.
  assert.equal(
    await derive('password', text('somesalt'), 1, 8, 64),
    '1437f91898f231ac18bc80cbcd32883b34264c2927195fec7a7773226927033688422945a19069302e7e70233131350f89cb8a96daa78cee92f6b8416a5efd6c',
  );
  assert.equal(
    await derive('xxx', salt, 5, 1000, 192),
    '86ee1f2c4862e436e14e38eec2fc081ad9f6f590b3a248938ac90de646a646b2367702e9899eb583b077a0405952418db4ce99671c27ab300ca0d9b86364583b' +
      '8ecec09464dc7ee43eb46c9cff884835bafe70d0e1a33837a474a156c1c3b5bb2e01b4fa95766dc9b272b934a1563d4860835581927affe0ab45edccd0721b18' +
      'a838722036528cc7b3600c596eb958a1d01261d4820671757e0c660774aa7a754aed3616df09b533fce92f7eb7e58ad2b4bef1ffe314b270b219d24795db0952',
  );
});

test('PIM : formules de VeraCrypt', () => {
  assert.equal(pbkdf2Iterations(0), 500_000);
  assert.equal(pbkdf2Iterations(485), 500_000);
  assert.equal(pbkdf2Iterations(1), 16_000);
  assert.deepEqual(argon2Params(0), { memoryKiB: 416 * 1024, iterations: 6 });
  assert.deepEqual(argon2Params(1), { memoryKiB: 64 * 1024, iterations: 3 });
  assert.deepEqual(argon2Params(31), { memoryKiB: 1024 * 1024, iterations: 13 });
  assert.deepEqual(argon2Params(32), { memoryKiB: 1024 * 1024, iterations: 14 });
});

import { generateKeyPairSync, sign, X509Certificate } from 'node:crypto';

// Test-only DER encoder for the short, definite-length fields in our single loopback certificate.
function der(tag: number, ...parts: Buffer[]): Buffer {
  const content = Buffer.concat(parts);
  const size = content.length;
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), content]);
}
const hex = (value: string) => Buffer.from(value, 'hex');
const sequence = (...parts: Buffer[]) => der(0x30, ...parts);

function loopbackCertificate() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const hostname = Buffer.from('fixture.example');
  const name = sequence(der(0x31, sequence(hex('0603550403'), der(0x0c, hostname))));
  const validity = sequence(der(0x17, Buffer.from('200101000000Z')), der(0x17, Buffer.from('491231235959Z')));
  const sha256WithRsa = hex('300d06092a864886f70d01010b0500');
  const subjectAltName = sequence(hex('0603551d11'), der(0x04, sequence(der(0x82, hostname))));
  const basicConstraints = sequence(hex('0603551d13'), der(0x04, sequence(hex('0101ff'))));
  const tbs = sequence(hex('a003020102020101'), sha256WithRsa, name, validity, name,
    publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, sequence(subjectAltName, basicConstraints)));
  const signature = der(0x03, Buffer.from([0]), sign('sha256', tbs, privateKey));
  const cert = new X509Certificate(sequence(tbs, sha256WithRsa, signature)).toString();
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert };
}

// A fresh key lives only in this test process. The client trusts this certificate explicitly.
export const watcherHttpsFixture = loopbackCertificate();

/** Synthetic PE headers for the Windows native-program check. These fixture bytes are never executed. */
export function nativePeFixture(): Buffer {
  const bytes = Buffer.alloc(4096);
  bytes.write('MZ');
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write('PE\0\0', 0x80);
  bytes.writeUInt16LE(0x8664, 0x84); // x64 machine
  bytes.writeUInt16LE(1, 0x86); // one section
  bytes.writeUInt16LE(0xf0, 0x94); // optional-header size
  bytes.writeUInt16LE(0x20b, 0x98); // PE32+
  bytes.writeUInt32LE(512, 0x188); // section size on disk
  bytes.writeUInt32LE(512, 0x18c); // section start on disk
  return bytes;
}

const fs = require('fs');
const path = require('path');
const out = path.join(__dirname, 'Richard_Najem_Resume.pdf');
const lines = [
  'Richard Najem',
  'Abu Dhabi, UAE',
  'richard.najem4@gmail.com',
  '+971 54 192 1269',
  'linkedin.com/in/richard-najem',
  '',
  'Senior Operations and Account Management',
];
const content = lines.map((line, i) => {
  const y = 750 - i * 18;
  const safe = line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  return `BT /F1 12 Tf 50 ${y} Td (${safe}) Tj ET`;
}).join('\n');
const stream = Buffer.from(content, 'latin1');
const objs = [];
objs.push('1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj');
objs.push('2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj');
objs.push('3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj');
objs.push(`4 0 obj<< /Length ${stream.length} >>stream\n${content}\nendstream\nendobj`);
objs.push('5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj');
const header = '%PDF-1.4\n';
let body = header;
const offsets = [0];
for (const o of objs) {
  offsets.push(Buffer.byteLength(body, 'latin1'));
  body += o + '\n';
}
const xrefStart = Buffer.byteLength(body, 'latin1');
let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
for (let i = 1; i <= objs.length; i++) {
  xref += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
}
body += xref;
body += `trailer<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
fs.writeFileSync(out, body, 'latin1');
console.log('wrote', out, fs.statSync(out).size);

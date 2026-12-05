// JSON 序列化避免 shell 展开和特殊字符破坏生成的源码。
const fs = require('node:fs');
const path = require('node:path');

function renderSmtpPreset(env) {
  const preset = {
    host: env.SMTP_HOST || '',
    port: env.SMTP_PORT || '',
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
  };
  return `export const SMTP_PRESET = ${JSON.stringify(preset, null, 2)};\n`;
}

if (require.main === module) {
  fs.writeFileSync(path.join(__dirname, '../src/main/utils/smtp-preset.local.ts'), renderSmtpPreset(process.env), 'utf8');
  console.log('已生成内置发件邮箱配置'); // 不记录配置值。
}
module.exports = { renderSmtpPreset };

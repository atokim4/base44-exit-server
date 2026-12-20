import nodemailer, { type Transporter } from 'nodemailer';

export interface Mail {
  to: string;
  subject: string;
  text?: string;
  html?: string;
  fromName?: string;
  attachments?: { filename: string; content?: string | Buffer; path?: string }[];
}

export interface Mailer {
  send(mail: Mail): Promise<{ messageId: string }>;
}

/** Keeps mail in memory (tests, or a server started without SMTP settings, which also logs a warning). */
export class MemoryMailer implements Mailer {
  readonly sent: Mail[] = [];
  async send(mail: Mail) {
    this.sent.push(mail);
    return { messageId: `memory-${this.sent.length}` };
  }
}

export interface SmtpSettings {
  url: string; // smtp(s)://user:pass@host:port
  from: string; // "App <no-reply@example.com>" or a bare address
}

export class SmtpMailer implements Mailer {
  private readonly transport: Transporter;
  private readonly s: SmtpSettings;
  constructor(s: SmtpSettings) {
    this.s = s;
    this.transport = nodemailer.createTransport(s.url);
  }
  async send(mail: Mail) {
    const address = this.s.from.match(/<([^>]+)>/)?.[1] ?? this.s.from;
    const from = mail.fromName ? { name: mail.fromName, address } : this.s.from;
    const info = await this.transport.sendMail({ from, to: mail.to, subject: mail.subject, text: mail.text, html: mail.html, attachments: mail.attachments });
    return { messageId: String(info.messageId) };
  }
}

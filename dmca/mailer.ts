/**
 * Mailer：DMCA 模組寄信的唯一出口（SMTP 經 nodemailer）。本檔負責同時在途寄信數的上限；「同信箱
 * 冷卻」由 service 層依 store 裡的未確認案判斷。測試替身（capturing double）定義在 dmca.test-support.ts。
 */
import { createTransport } from 'nodemailer';
import type { DMCACounterNoticeV1 } from './types';

/** 傳送營運者控制的郵件，且不向領域層暴露具體傳輸實作。 */
export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}

/** 表示有界郵件佇列無法再接受一筆投遞。 */
export class MailerQueueFullError extends Error {
  constructor() {
    super('mailer-queue-full');
    this.name = 'MailerQueueFullError';
  }
}

/** 透過設定的郵件管道將反通知投遞給原申訴人。 */
export interface CounterNoticeDeliveryPort {
  deliverToClaimant(input: {
    readonly claimantEmail: string;
    readonly counterNotice: DMCACounterNoticeV1;
  }): Promise<void>;
}

/** 將通用郵件器轉接為反通知投遞連接埠。 */
export function createMailerCounterNoticeDelivery(mailer: Mailer): CounterNoticeDeliveryPort {
  return {
    async deliverToClaimant({ claimantEmail, counterNotice }) {
      const content = counterNotice.takenDownContent
        .map(
          (item, index) =>
            `${index + 1}. CID: ${item.cid}\nOriginal URL: ${item.url}\nDescription: ${item.description}`,
        )
        .join('\n\n');
      await mailer.send(
        claimantEmail,
        'DMCA counter-notice received',
        [
          `Schema version: ${counterNotice.schemaVersion}`,
          `Uploader name: ${counterNotice.uploaderName}`,
          `Uploader email: ${counterNotice.uploaderEmail}`,
          `Uploader phone: ${counterNotice.uploaderPhone}`,
          `Uploader address: ${counterNotice.uploaderAddress}`,
          `Original notice ID: ${counterNotice.originalNoticeId}`,
          `Removed content and original locations:\n${content}`,
          'Good-faith statement: removal resulted from mistake or misidentification.',
          'Perjury statement: the counter-notice is submitted under penalty of perjury.',
          `Federal District Court: ${counterNotice.federalDistrict}`,
          'Service acceptance: accepts service from the claimant or claimant agent.',
          `Signature: ${counterNotice.signature}`,
          `Signature date: ${counterNotice.signatureDate}`,
          `Submitted at: ${new Date(counterNotice.submittedAt).toISOString()}`,
        ].join('\n\n'),
      );
    },
  };
}

/** 設定同時在途的寄信數上限。 */
export interface MailerOptions {
  /** 同時在途（sendMail 未完成）的寄信數上限。達到上限時新的寄信不排隊，拋 {@link MailerQueueFullError}。 */
  maxInFlight?: number;
}

const DEFAULT_MAX_IN_FLIGHT = 20;

/** 建立由 Nodemailer 支援的有界 SMTP 郵件器。 */
export function createNodemailerMailer(smtpUrl: string, options: MailerOptions = {}): Mailer {
  const transporter = createTransport(smtpUrl);
  const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
  let inFlight = 0;

  return {
    async send(to, subject, text) {
      if (inFlight >= maxInFlight) {
        throw new MailerQueueFullError();
      }
      inFlight++;
      try {
        await transporter.sendMail({ to, subject, text });
      } finally {
        inFlight--;
      }
    },
  };
}

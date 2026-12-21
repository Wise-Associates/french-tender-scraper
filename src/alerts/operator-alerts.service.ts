import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import nodemailer from 'nodemailer';
import { maskContactDetails } from '../analysis/offer-analysis';
import { explainSmtpError, parseSmtpConfig, SmtpConfig, smtpTransportOptions } from '../ao-mail/ao-mailer';
import { TendersRepository } from '../tenders/tenders.repository';
import { AlertKind, isReminderDue, OperatorAlert, parseAlertsTo } from './operator-alerts';

const SMTP_KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'MAIL_FROM'] as const;

/**
 * Sends one alert, to every address at once, over its own SMTP connection
 * (alerts are rare). Resolves with the number of addresses the SMTP server
 * refused; rejects when it refused them all.
 */
@Injectable()
export class AlertMailer {
  async send(config: SmtpConfig, to: readonly string[], alert: OperatorAlert): Promise<number> {
    const transport = nodemailer.createTransport(smtpTransportOptions(config));
    try {
      const info = await transport
        .sendMail({ from: config.MAIL_FROM, to: [...to], subject: alert.subject, text: alert.text })
        .catch((error: unknown) => {
          throw explainSmtpError(error);
        });
      const refused = (info.rejected ?? []).length;
      // nodemailer already rejects when every recipient is refused; this keeps an alert nobody received from counting as sent.
      if (refused >= to.length) throw new Error('The SMTP server refused every ALERTS_TO address: check them.');
      return refused;
    } finally {
      transport.close();
    }
  }
}

/**
 * Emails ALERTS_TO when something only a person can fix blocks the scraper
 * (ADR 0005): first occurrence at once, then a reminder at most every
 * REMINDER_INTERVAL_MS while it lasts. The addresses are never logged.
 */
@Injectable()
export class OperatorAlertsService {
  private readonly logger = new Logger(OperatorAlertsService.name);
  private readonly to: readonly string[];

  constructor(
    private readonly repository: TendersRepository,
    private readonly config: ConfigService,
    private readonly mailer: AlertMailer,
  ) {
    // Validated at startup: a typo must not silently disable the alerts.
    this.to = parseAlertsTo(config.get<string>('ALERTS_TO'));
    if (this.to.length === 0) this.logger.warn('ALERTS_TO is empty: expired sessions and Claude credit problems are only logged');
  }

  /**
   * Never throws: a failed alert must not fail the run. An email that could
   * not be sent is not recorded, so the next run tries again.
   */
  async raise(alert: OperatorAlert, now: Date): Promise<void> {
    if (this.to.length === 0) {
      this.logger.warn(`Alert "${alert.subject}" not emailed: ALERTS_TO is empty`);
      return;
    }
    try {
      if (!isReminderDue(this.repository.alertLastSentAt(alert.kind), now)) return;
      const smtp = parseSmtpConfig(Object.fromEntries(SMTP_KEYS.map((key) => [key, this.config.get<string>(key)])));
      const refused = await this.mailer.send(smtp, this.to, alert);
      // Recorded even when some addresses were refused: the others received it and must not get it again at every run.
      this.repository.markAlertSent(alert.kind, now.toISOString());
      if (refused > 0) {
        this.logger.error(
          `Alert "${alert.subject}" emailed, but the SMTP server refused ${refused} of the ${this.to.length} ALERTS_TO addresses: check them`,
        );
      } else {
        this.logger.log(`Alert "${alert.subject}" emailed to ALERTS_TO`);
      }
    } catch (err) {
      // The SMTP server's refusal usually quotes the recipient: keep ALERTS_TO out of the logs.
      this.logger.error(`Alert "${alert.subject}" not emailed, retried at the next run: ${maskContactDetails(message(err))}`);
    }
  }

  /** The problem is gone: the next occurrence is emailed at once. Never throws, like raise(). */
  resolve(kind: AlertKind): void {
    try {
      if (this.repository.alertLastSentAt(kind) === null) return;
      this.repository.clearAlert(kind);
      this.logger.log(`Alert ${kind} resolved`);
    } catch (err) {
      this.logger.error(`Alert ${kind} could not be marked resolved: ${message(err)}`);
    }
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

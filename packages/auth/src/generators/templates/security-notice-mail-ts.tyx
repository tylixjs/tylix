import { Mailable } from '@tylix/mail';

export interface SecurityNotice {
    title: string;
    message: string;
    time: string;
    ip: string;
    device: string;
    secureUrl: string;
}

export class SecurityNoticeMail extends Mailable {
    constructor(private notice: SecurityNotice) {
        super();
    }

    build() {
        return {
            subject: this.notice.title,
            view: 'security-notice',
            data: { ...this.notice },
        };
    }
}

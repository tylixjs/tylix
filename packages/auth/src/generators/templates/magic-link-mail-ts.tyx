import { Mailable } from '@tylix/mail';

export class MagicLinkMail extends Mailable {
    constructor(private signInUrl: string) {
        super();
    }

    build() {
        return {
            subject: 'Your sign-in link',
            view: 'magic-link',
            data: { signInUrl: this.signInUrl },
        };
    }
}

// The scaffold's mail_logs table: every send is recorded, so the
// conformance run reads reset links out of it as /dev/mail does.
export const up = async (schema) => {
    await schema.createTable("mail_logs", (table) => {
        table.increments("id");
        table.string("recipient");
        table.string("subject");
        table.text("body");
        table.string("driver");
        table.string("status");
        table.text("error");
        table.timestamps();
    });
};

export const down = async (schema) => {
    await schema.dropTable("mail_logs");
};

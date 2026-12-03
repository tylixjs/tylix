// The jobs table every new app has (create-tylix writes it): the
// generated UserObserver queues the welcome email here on sign-up.
export const up = async (schema) => {
    await schema.createTable("jobs", (table) => {
        table.increments("id");
        table.string("job");
        table.text("payload");
        table.string("status");
        table.integer("attempts");
        table.text("error");
        table.datetime("available_at");
        table.timestamps();
        table.index(["status", "available_at"]);
    });
};

export const down = async (schema) => {
    await schema.dropTable("jobs");
};

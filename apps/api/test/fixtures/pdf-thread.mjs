// Run by pdfThreads.test.ts in a process of its own (pdf/threads.ts onProcess), as the PDF's is: it
// answers the message it's sent with that and the data sent with it, or for "spin" keeps busy for
// good, for "exit" stops, for "throw" fails, and for "env" answers the names in its environment.
process.once("message", ({ data, message }) => {
  if (message === "spin") for (;;);
  if (message === "exit") process.exit(3);
  if (message === "throw") throw new Error("Broke");
  if (message === "env") return process.send({ env: Object.keys(process.env) });
  process.send({ echo: message, data });
});

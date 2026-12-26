import { format } from "node:util";

const jobs = {
  Common: "../Common.js",
  Easa: "../Easa.js",
  IndoDomestic: "../IndoDomestic.js",
  IndoGlobal: "../IndoGlobal.js",
  IraWar: "../IraWar.ts",
  RusWar: "../RusWar.js",
  UKMTO: "../UKMTO.js",
};

export default async ({ req, res, log, error }) => {
  console.log = console.warn = (...a) => log(format(...a));
  console.error = (...a) => error(format(...a));

  const job = req.query.job;
  if (!Object.hasOwn(jobs, job)) return res.text("unknown job", 400);

  try {
    const { default: run } = await import(jobs[job]);
    const out = await run();

    if (out instanceof Response) {
      const body = await out.text();
      (out.ok ? log : error)(body);
      return res.text(body, out.status);
    }
    log(job + " done");
    return res.text("ok");
  } catch (e) {
    error(e.stack || e.message);
    return res.text("failed", 500);
  }
};

/**
 * Settings → Your data: the nightly database backups (BackupsCard), everything the business keeps here
 * as one .zip of spreadsheets, to keep or to take to another
 * app (exportData.ts), and the open work brought over from Jobber (ImportJobberDialog). Owners only.
 */
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Section } from "@/components/ui/Section";
import { downloadBlob } from "@/lib/csv";
import { errorMessage } from "@/lib/errors";
import { useSession } from "@/lib/session";
import { startTask } from "@/lib/tasks";
import { BackupsCard } from "./BackupsCard";
import { exportEverything } from "./exportData";
import { ImportJobberDialog } from "./ImportJobberDialog";

export function DataSettings() {
  const session = useSession();
  const [step, setStep] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  // Reading everything can take a while, so it reports in the task island too, and carries on if you leave the page.
  const download = useMutation({
    meta: { inline: true },
    mutationFn: async () => {
      const task = startTask({ label: "Downloading your data", detail: "Getting ready…" });
      try {
        const { name, blob } = await exportEverything(session, (what) => {
          setStep(what);
          task.rename("Downloading your data", what);
        });
        downloadBlob(name, blob);
        task.done("Your data is downloaded");
      } catch (error) {
        task.fail(errorMessage(error));
        throw error;
      }
    },
    onSettled: () => setStep(null),
  });

  return (
    <>
      <Section level={3} title="Coming from Jobber?">
        <div className="set-stack">
          <p className="set-note">
            Bring over what&apos;s still open there: quotes waiting on clients, unpaid invoices with their balance, and active one-off and recurring jobs. Your clients can come with them. Nothing is sent to clients or charged.
          </p>
          <Button icon="upload" onClick={() => setImporting(true)}>Bring in your Jobber work</Button>
        </div>
        {importing && <ImportJobberDialog onClose={() => setImporting(false)} />}
      </Section>
      <Section level={3} title="Download all your data">
        <div className="set-stack">
          <p className="set-note">
            Everything {session.company.name} keeps in Echo Glass, as one .zip file. Keep it as a copy, or take it to another app. It opens on any computer, with nothing to install.
          </p>
          <ul className="app-steps">
            <li><strong>Spreadsheets</strong> of clients, properties, requests, quotes, jobs, visits, invoices, payments, expenses, the price list, the team, timesheets and equipment, for Excel, Google Sheets or another app&apos;s import.</li>
            <li><strong>Files ready for Jobber</strong>: clients, quotes, jobs and invoices laid out the way Jobber&apos;s imports read them, with the steps to bring them in.</li>
          </ul>
          <p className="set-note">Photos, signed documents and messages aren&apos;t in it yet. It includes pay rates and subcontractors&apos; details, so keep it somewhere safe.</p>
          <Button variant="primary" icon="download" loading={download.isPending} slowHint={false} onClick={() => download.mutate()}>
            {download.isPending ? step ?? "Getting ready…" : "Download all your data"}
          </Button>
        </div>
      </Section>
      <BackupsCard />
      <Section level={3} title="Moving to Jobber">
        <div className="set-stack">
          <ol className="app-steps">
            <li>Download your data and unzip it.</li>
            <li>Open the jobber folder and read its READ ME.</li>
            <li>In Jobber, as an admin, import the files in their numbered order: clients, then quotes, jobs and invoices.</li>
          </ol>
          <p className="set-note">
            Jobber&apos;s imports don&apos;t take payments, a job&apos;s line items, or lost quotes. The READ ME says what comes in differently, and the spreadsheets keep all of it.
          </p>
        </div>
      </Section>
    </>
  );
}

import { notifications } from "@mantine/notifications";

/**
 * Show the warnings a ticket save returned (#1007), such as "no Pillar". The
 * save already succeeded; these only tell the person what to fix.
 */
export function showTicketWarnings(warnings: readonly string[] | undefined): void {
  for (const message of warnings ?? []) {
    notifications.show({ color: "yellow", title: "Ticket saved", message, autoClose: 8000 });
  }
}

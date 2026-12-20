/** Shared by the staff bell, Notifications and its API. All dates are ISO. */
export type NotificationRole = "membership" | "treasurer";
export type NotificationState = "attention" | "underway" | "resolved";
export type NotificationItem = {
  id: string;
  kind: "duplicates" | "payment";
  role: NotificationRole;
  title: string;
  description: string;
  state: NotificationState;
  updatedAt: string;
  version: number;
  history: { at: string; note: string; role: NotificationRole; actorName?: string; referredTo?: NotificationRole }[];
  count?: number;
  stripeRef?: string;
  stripeUrl?: string;
  amount?: string;
  referredTo?: NotificationRole;
  referTo?: NotificationRole;
  canRefer?: boolean;
  canUpdate?: boolean;
  canRefund?: boolean;
};
export type NotificationUpdate = {
  id: string;
  version: number;
  action: "progress" | "resolve" | "refer" | "refund";
  note?: string;
};
export type NotificationsResponse = { enabled: boolean; items: NotificationItem[] };

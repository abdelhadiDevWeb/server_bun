/** Fields that must never leave the server in a public response (H1). */
export const PRIVATE_ACCOUNT_FIELDS =
  "-password -pushToken -deviceId -platform -pushTokenUpdatedAt -tokenVersion -banned";

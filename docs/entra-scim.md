# Set up Microsoft Entra provisioning

1. In Cloudable, open **Integrations → Directory sync (SCIM)** as an org admin. Select
   **Create token** and copy the Tenant URL and token. The control plane's HTTPS URL must be
   reachable from Entra.
2. In the Entra admin center, open the Cloudable enterprise app or create a non-gallery app.
   Under **Provisioning**, create an automatic provisioning configuration. Use the Cloudable
   **Tenant URL** ending in `/scim/v2` and paste the token into **Secret Token**. Select
   **Test Connection**, then save the configuration.
3. Enable user provisioning and disable group provisioning. Set the scope to assigned users and
   groups, then assign the people to sync. Review the user mappings below.
4. Use **Provision on demand** for one assigned user. Check their email, name and sync status on
   Cloudable's **People** page. Start provisioning and check Entra's provisioning logs.

| Entra attribute | SCIM attribute |
| :--- | :--- |
| `userPrincipalName` | `userName` (matching attribute) |
| `objectId` | `externalId` |
| `mail` | `emails[type eq "work"].value` |
| `displayName` | `displayName` |
| Entra's default account-status expression | `active` |

Use the email people sign in with. Cloudable uses `userName` as the email when Entra omits
`emails` and `userName` is an email address. To rotate the token, create a new one, update the
Entra configuration, test the connection, then revoke the old token in Cloudable.

[Microsoft Entra SCIM provisioning reference](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/use-scim-to-provision-users-and-groups)

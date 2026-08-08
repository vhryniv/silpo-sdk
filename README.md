# silpo-sdk

Невелика TypeScript-обгортка для прямого виклику офіційного MCP-сервера «Сільпо» — без агента.

## Встановлення

```bash
npm install silpo-sdk
```

Потрібен Node.js 22 або новіший.

## Виклик інструмента

```ts
import { createSilpoClient } from "silpo-sdk";

// Якщо не вказано accessToken/authProvider, під час першого виклику відкриється
// сторінка входу в «Сільпо», а облікові дані OAuth буде збережено в
// ~/.silpo/auth.json для подальшого використання у скриптах.
const silpo = createSilpoClient();

try {
  console.log(await silpo.get_my_profile());
  console.log(await silpo.get_loyalty_info());
} finally {
  await silpo.close();
}
```

Кожен актуальний інструмент сервера також експортується як іменований хелпер:

```ts
import { createSilpoClient, silpo_get_products } from "silpo-sdk";
const silpo = createSilpoClient({ accessToken: process.env.SILPO_MCP_ACCESS_TOKEN });
const result = await silpo_get_products(silpo, {
  branchId: "...",
  deliveryType: "DeliveryHome",
  timeslotStart: "...",
  timeslotEnd: "...",
  category: "...",
});
console.log(result.products);
```

Ці самі згенеровані інструменти також доступні як типізовані методи клієнта,
тому не потрібно щоразу передавати клієнт:
```ts
const silpo = createSilpoClient();const result = await silpo.get_products({
  branchId: "...",
  deliveryType: "DeliveryHome",
  timeslotStart: "...",
  timeslotEnd: "...",
  category: "...",
});
```

Типізовані хелпери безпосередньо повертають дані з `structuredContent`.
Використовуйте низькорівневий метод `callTool()`, якщо потрібен необроблений
конверт MCP.

За замовчуванням облікові дані зберігаються у `$HOME/.silpo/auth.json` з
правами доступу 600. Змініть шлях за допомогою `authFile`. Щоб натомість
використовувати серверний токен, передайте `accessToken`; для власного OAuth-
потоку передайте `authProvider`.

Для входу та оновлення токена через OAuth 2.1 + PKCE передайте реалізацію
`OAuthClientProvider` з `@ai-sdk/mcp` як `authProvider` замість `accessToken`.

Стандартна кінцева точка — `https://mcp.silpo.ua/mcp`. Назви інструментів і
схеми аргументів динамічні, тому використовуйте `listTools()`, щоб дізнатися
про актуальні можливості.

## Документація

Документація MCP доступна за посиланням:
[ai-factory.silpo.ua/docs/mcp](https://ai-factory.silpo.ua/docs/mcp).

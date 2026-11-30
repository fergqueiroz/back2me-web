@AGENTS.md

# Back2Me Global — back2me-web

Plataforma de achados e perdidos: **hardware** (tags QR gravados a laser) + **SaaS** de recuperação.
O encontrador escaneia o QR com a câmera — **sem app, sem conta, sem bateria** — e fala com o dono
por chat anônimo, ligação mascarada ou Mail-It-Back.

Referência completa da empresa: [docs/back2me_global_empresa_completo.md](docs/back2me_global_empresa_completo.md)

---

## Stack

| Camada | Tecnologia |
|---|---|
| Framework | Next.js 16.2.2 (App Router) — **breaking changes vs. versões antigas, ver AGENTS.md** |
| UI | React 19.2.4 |
| Estilo | Vanilla CSS + CSS Variables (`src/app/globals.css`), glassmorphism |
| Dados/Auth/Realtime/Storage | Supabase (`@supabase/supabase-js` 2.103.2, `@supabase/ssr` 0.10.2) |
| Pagamentos | Stripe 22.0.1 (+ PayPal como alternativo) |
| Voz | Twilio 5.13.1 / `@twilio/voice-sdk` 2.18.1 |
| Frete | EasyPost 8.8.0 (UPS, FedEx, USPS, DHL) |
| QR | `html5-qrcode` 2.3.8 (leitura), `qrcode.react` 4.2.0 (render) |

## Estrutura

```
src/app/
├── page.js              # Landing
├── globals.css          # Design system (fonte única de tokens)
├── scan/[tagId]/        # Experiência PÚBLICA do encontrador
├── dashboard/           # Área do proprietário
├── admin/               # 13 módulos administrativos
├── checkout/  login/  auth/
└── api/                 # billing, chat, checkout, inquire, shipping, tags, voice, webhooks
src/lib/supabase/        # clients: client / server / admin
src/config/shipping.js   # margens e tamanhos de pacote
supabase/migration.sql   # schema + RLS
```

---

## Regras invioláveis do produto

Estas não são preferências de estilo — quebrar qualquer uma quebra a promessa central do produto.

1. **Nunca exigir app, download ou conta do encontrador.** Qualquer fluxo em `/scan/[tagId]` tem
   que funcionar no navegador de um estranho, na primeira tentativa, em qualquer país.
2. **Nunca expor dados de contato do proprietário** (telefone, email, endereço) ao encontrador.
   Chat é anônimo; ligação é mascarada via Twilio; endereço só vai para a etiqueta do EasyPost.
3. **Nunca expor dados do encontrador** ao proprietário além do necessário (sessão anônima,
   cidade/país, coordenadas do scan).
4. **Todo scan gera um `scan_events`** com GPS + cidade/país e notifica o proprietário em tempo real.
5. **Informação médica é crítica**, não decorativa. No scan page ela aparece com destaque, acima da
   dobra, sem depender de interação.
6. **RLS é a linha de defesa.** Toda tabela nova nasce com RLS habilitado. Ver matriz abaixo antes de
   escrever qualquer policy.

---

## Modelo de dados (essencial)

`profiles` → `tags` → (`scan_events`, `messages`, `chat_sessions`, `emergency_contacts`, `shipments`)

**Tags** — `qr_code` único no formato `B2M-[TIPO]-[CÓDIGO]`:

| Prefixo | Tipo |
|---|---|
| `B2M-WR` | wristband |
| `B2M-PT` | pet_tag |
| `B2M-LT` | luggage_tag |
| `B2M-ST` | sticker |

**Ciclo de vida do tag** (`tags.status`) — não pule etapas ao escrever lógica de admin/inventário:

```
unregistered → generated → manufactured → in_stock → sold → active ⇄ inactive
```

**Planos** (`profiles.plan` / `tag_limit`): `starter` = 3 · `plus` = 6 · `elite` = 12.
`plan_status`: `active` | `past_due` | `cancelled` | `incomplete`.

**Shipments** (`status`): `awaiting_owner_payment` → `label_generated` → `in_transit` → `delivered`.

**Realtime habilitado em:** `messages`, `scan_events`.

### Matriz de RLS

| Tabela | Política |
|---|---|
| `profiles` | só o próprio usuário lê/edita |
| `tags` | dono gerencia; **leitura pública** (necessária para o scan) |
| `scan_events` | dono lê; **insert público** (o encontrador é anônimo) |
| `messages` | dono lê os seus; encontrador lê por `session_id`; insert bloqueado se a sessão está `closed` |
| `emergency_contacts` | dono gerencia; leitura pública para tags ativos |
| `shipments` | dono lê/atualiza; criação só via Admin Client |
| `inventory_*`, `admin_audit_logs` | só Admin Client (bypass RLS) |

> Use o **Admin Client** (`src/lib/supabase/admin`) apenas em API routes server-side — nunca em
> componente cliente, nunca em rota alcançável por encontrador anônimo sem validação de sessão.

---

## Precificação do Mail-It-Back

Regra de margem (implementada em `src/config/shipping.js` — não duplique o cálculo em outro lugar):

```
final = custo_base + (custo_base × 15%) + $1.00, arredondado para cima terminando em .99
ex.: $5.00 → $6.75 → $6.99   (lucro $1.99)
```

Tamanhos: `envelope` · `small` · `medium` · `large`.
UPS e FedEx aceitam **QR drop-off** (sem impressora); USPS e DHL exigem etiqueta impressa.

### Assinaturas

| Plano | Itens | Mensal | Anual |
|---|---|---|---|
| Starter Kit | 3 | $4.90 | $49.00 |
| Combo Plus ⭐ | 6 | $6.90 | $69.00 |
| Elite 12 | 12 | $9.90 | $99.00 |
| Item adicional | +1 | $1.00 | — |

Anual = 2 meses grátis. Todos os planos incluem **todos** os recursos — a diferença é só o
`tag_limit`. Não crie feature gating por plano.

---

## Marca e UI

| Token | Hex | Uso |
|---|---|---|
| `var(--orange)` | `#FF5A22` | primária, CTAs, urgência |
| `var(--navy)` | `#1A2744` | secundária, texto, autoridade |
| `var(--off-white)` | `#F8F9FB` | fundo de seções |
| `var(--border-gray)` | `#E5E7EB` | bordas e divisores |

Fonte **Geist** via `next/font`. Headlines: peso 800, letter-spacing `-0.3px` a `-0.5px`.
Sempre use as CSS variables de `globals.css` — não hardcode hex em componentes.

**Tom por superfície:** landing = emocional e urgente (nunca alarmista) · dashboard = limpo e
funcional · **scan page = caloroso, acolhedor, instruções óbvias** (a pessoa ali é um estranho
tentando ajudar) · admin = técnico e denso em dados.

Taglines oficiais: *"The World's Smartest Lost & Found Platform"* · *"Just one snap away."* ·
*"No apps. No batteries. No friction."*

---

## Ao trabalhar neste repo

- **Next.js 16 tem breaking changes** — consulte `node_modules/next/dist/docs/` antes de escrever
  código de rotas, params ou caching. Não confie na memória.
- Mudança de schema → atualize `supabase/migration.sql` **e** a policy de RLS correspondente.
- Toda mudança em `/scan/[tagId]` passa pelas regras invioláveis 1–5 acima antes de ser dada como pronta.
- Ações de admin que alteram dados devem gravar em `admin_audit_logs`.
- Nunca commite chaves. Segredos vivem em `.env` (Stripe, Twilio, EasyPost, Supabase service role).
- Escrita voltada ao usuário final é em **inglês** (produto é US/global); documentação interna em
  português está em `docs/`.

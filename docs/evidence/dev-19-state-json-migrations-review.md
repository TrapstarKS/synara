# DEV-19: revisão independente das migrações de `state.json` (companion mobile-remote)

- **Base revisada:** `5083da1cd` (`plano/integracao`). Antes da trilha: `1fee61da2`, o pai de primeira linha do merge de DEV-02.
- **Cartões:** DEV-02 `c07120c2c`, DEV-03 `7ad6a05a4`, DEV-04 `885f34a64`, DEV-07 `148712d31`, DEV-08 `7100655a7` (acrescenta `peers[].expiresAt`/`renew`) e DEV-18 `42bb65588`.
- **Arquivos:** `extensions/mobile-remote/lib/store.mjs` (`openStore`), `lib/peers.mjs` (`revealPeerSecrets`, `sealPeerSecrets`, tombstones), `server.mjs` (escritores do estado) e `apps/desktop/src/main.ts` (`readMobileCompanionStateKey`).

## Veredito

**APROVADO para o merge, sem perda de dados.** Todas as mudanças mantêm `version: 1` e só acrescentam campos opcionais. A versão anterior abre o estado novo, preserva cada campo novo ao salvar, e o ciclo de ida e volta devolve o estado idêntico.

**BLOQUEIO PREVENTIVO, para um cartão futuro:** a release que apagar o texto puro dos tokens, conforme o `ponytail` em `sealPeerSecrets`, não pode sair sem as condições da seção 4. Nesse ponto a cifra deixa de ser aditiva e há perda de credencial.

## 1. Campos novos e como a versão anterior os trata

| Cartão    | Campo                                                                            | Versão anterior (`1fee61da2`)                                                             |
| --------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| DEV-02    | `pairing.kind`, `devices[].kind` (`phone`/`peer`)                                | Ignora; todo device tem o mesmo poder, como antes                                         |
| DEV-03    | `devices[]` bridge (`kind: peer`, `hubOrigin`, `phoneId`), `peers[].bridgeToken` | Ignora; o device bridge ocupa uma vaga do limite de 32                                    |
| DEV-04/05 | `pendingPeers[]` (`expiresAt` de 10 min, `acceptedAt`)                           | Ignora; os itens vencidos são podados na próxima escrita da versão nova                   |
| DEV-07    | `tombstones[]` (`origin`, `reason`, `bridgeToken` opcional)                      | Ignora; **reabre S7 enquanto roda** (re-pareamento automático)                            |
| DEV-08    | `peers[].expiresAt`, `peers[].renew`                                             | Ignora. Peer legado sem `expiresAt` não é tratado como vencido (`undefined <= n` é falso) |
| DEV-18    | `peers[]/tombstones[].tokenSealed`, `bridgeTokenSealed` (AES-256-GCM, `v1.`)     | Ignora; usa o `token` em texto puro, que continua sendo gravado                           |

`openStore` antigo e novo validam só `version === 1`, `devices[]` e `outbox[]`. Nenhum campo novo entra nessa checagem.

## 2. Verificação com fixtures

Rodei [dev-19-state-json-fixtures.mjs](dev-19-state-json-fixtures.mjs) com o `store.mjs` antigo (extraído de `1fee61da2` por `git archive` para `/tmp`) e o atual. Todos os tokens são valores falsos.

```sh
node docs/evidence/dev-19-state-json-fixtures.mjs <abs: lib antiga> <abs: extensions/mobile-remote/lib>
```

| #   | Cenário                                                                                          | Resultado                                                                              |
| --- | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| 1   | Fixture v1 legada aberta pela versão nova sem chave                                              | ok: estado igual e arquivo salvo igual byte a byte                                     |
| 2   | Legada aberta pela versão nova com chave                                                         | ok: memória igual; o arquivo mantém o texto puro e só ganha `*Sealed`                  |
| 3   | Estado com todos os campos novos (chave) aberto e salvo pela versão antiga, e reaberto pela nova | ok: a antiga lê os tokens e preserva todos os campos; a nova devolve o estado idêntico |
| 4   | Rollback troca o token (o `Object.assign` antigo deixa `tokenSealed` obsoleto) e a nova reabre   | ok: o texto puro vence e a cópia obsoleta é descartada                                 |
| 5   | Chave trocada (A para B)                                                                         | ok: abre pelo texto puro e recifra com B                                               |
| 6   | Execução com chave seguida de uma sem chave (CLI, `service.mjs`, Linux `basic_text`)             | ok: tokens mantidos e cópias cifradas descartadas, sem perda                           |
| 7   | Replay: abrir e salvar 3 vezes com chave                                                         | ok: estável, salvo o IV                                                                |
| 8   | [simula N+1] só cifrado, aberto com chave, depois sem chave                                      | ok: a chave restaura; sem chave, a cópia cifrada fica intacta                          |
| 9   | [simula N+1] só cifrado, aberto pela versão antiga ou com chave errada                           | **token indisponível: perda**                                                          |
| 10  | `state.json` corrompido                                                                          | as duas versões lançam erro; não há backup nem recuperação                             |

Também rodei `npm test` em `extensions/mobile-remote`: 147 testes, 146 passam, 0 falham e 1 é pulado.

## 3. Riscos (nenhum bloqueia este merge)

1. **Rollback reabre S2 e S7, sem perder dados.** O binário antigo cria device direto em `peer-pair`, ignora tombstones e não reexecuta o `self-revoke` pendente (`tombstones[].bridgeToken`). Ao voltar para a versão nova, `retryRevocations` retoma. É esperado para uma migração aditiva; registre nas notas de release.
2. **Peer e tombstone podem coexistir depois de um rollback.** Se, na versão antiga, o dono parear de novo uma origem em tombstone, o `upsertPeer` antigo não limpa o tombstone. Na versão nova, o `peer-pair` vindo dessa origem recebe 403 e `retryRevocations` revoga o bridge **antigo** (`bridge.id`/`phoneId` antigos), o que é inofensivo. Um pareamento manual resolve. Baixo.
3. **Crash entre `save()` e a resposta, no resgate do pedido aceito (DEV-04/05).** O pedido é consumido e os dois devices ficam órfãos. O hub não recebe os cookies e volta a pedir, e o dono precisa aceitar de novo. Os órfãos ocupam vagas até a próxima redenção, que filtra `devices` por `hubOrigin`, ou até vencer em 90 dias. Não há perda.
4. **Neste release, DEV-18 ainda não dá confidencialidade.** O texto puro segue ao lado da cópia cifrada, por desenho, para permitir rollback. S3 só fecha na release que apagar o texto puro.
5. **Escrita sem `fsync` e sem backup.** Isso já existia antes da trilha. `save()` grava em `.tmp` e faz `rename`, sem `fsync`. Um JSON corrompido derruba o companion (cenário 10), e a única saída é apagar `state.json`, o que perde todos os pareamentos. Sugestão de cartão: `fsync` mais `state.json.bak` antes de sobrescrever.
6. **Fora do escopo de migração (segurança):** `deviceFor` não olha `kind`. O token bridge enviado como cookie `synara-mobile` recebe poder de phone. Hoje isso não é escalada, porque quem tem o bridge também tem o token phone, mas a meta do DEV-03 ("a ponte nunca tem o poder do celular") ainda não é imposta. Encaminhar a DEV-28/DEV-36.
7. **Cosmético:** o comentário de `newPairing` diz que device sem `kind` é owner legado, mas a listagem admin mostra `kind ?? "phone"`. Hoje os dois papéis têm o mesmo poder.

## 4. Condições para a release que apagar o texto puro (N+1)

1. Só apague o texto puro depois que uma release inteira (N, esta) gravar os dois formatos. O rollback suportado passa a ser só até N, que abre o formato cifrado se tiver a chave.
2. `readMobileCompanionStateKey` nunca deve gerar uma chave nova quando `state.json` já tem campos `*Sealed`. Hoje, se `state-key.sealed` sumir (ENOENT), ele gera outra chave em silêncio; com texto puro isso é inofensivo (cenário 5), sem ele é perda (cenário 9).
3. Instalações que rodam sem chave (CLI, `service.mjs`, VPS, Linux `basic_text`) continuam em texto puro. Nunca devem receber um estado só cifrado.
4. Credencial ilegível vira estado "reparear" visível ao dono (peer com erro), nunca uma falha silenciosa ou um crash.
5. Fixture de rollback N+1 para N (com chave) e N+1 para N−1 (documentando a perda) no teste do cartão, mais uma nova revisão independente.

## Checks

| Check                                                                          | Resultado                          |
| ------------------------------------------------------------------------------ | ---------------------------------- |
| Fixtures (script acima, store antigo e atual)                                  | 10/10 ok                           |
| `npm test` em `extensions/mobile-remote` (depois de `npm ci --ignore-scripts`) | 146 pass, 0 fail, 1 skip           |
| `migrations:check`                                                             | não se aplica: não há migração SQL |

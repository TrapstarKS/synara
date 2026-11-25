# Gestor TAP

Extensão privada de planejamento para uma instalação própria do agentes.chat. O painel e as ferramentas MCP usam o mesmo arquivo SQLite. O serviço verifica a sessão do titular na instância existente. Não há credenciais, automação de navegador nem integração de pagamento com o TAP.

- `planner.py` calcula datas civis, união de intervalos, orçamento e cenários de uma oferta por conta. A expiração informada é o primeiro dia sem acesso. O painel e o agente também recebem o último dia com acesso, inclusive. Um ciclo desconhecido só projeta cobranças com data informada. Reassinar manualmente é uma intenção até o titular confirmar pagamento e nova renovação.
- O limite começa em cinco e aceita de uma a doze contas. O comparativo inclui uma conta acima do limite para mostrar a cobertura marginal. O calendário usa intervalos com fim exclusivo. Os dias sem promoção e aqueles sem disponibilidade conhecida são apresentados separadamente.
- O horizonte financeiro é de 91 dias. O planejamento de novas contas fixa datas existentes e busca janelas completas de sete dias em que a contratação ainda pode ser feita. Preenche primeiro os intervalos entre ofertas de contas existentes. Aceita sobreposição com essas ofertas se a nova janela cobrir dias nesse intervalo. Em seguida maximiza dias distintos, prioriza trocas consecutivas e prefere datas mais próximas. A primeira renovação após uma reassinatura manual entra como oportunidade condicional. Em uma conta com ciclo conhecido, a projeção considera o próximo ciclo possível quando a oferta atual já foi usada. Cobranças posteriores são projeções caso o plano continue, e uma nova data confirmada substitui a estimativa. O agente e o painel usam o mesmo período da rotação para comparar os dias cobertos por quatro ou cinco contas. O mês escolhido recorta essa mesma sequência para comparar cobertura e lacunas. Não supõe repetição indefinida da oferta. A soma de preços por ciclo é um cenário, enquanto o gasto realizado vem apenas de pagamentos registrados.
- A visão geral e `finance.byMonth` mostram o gasto registrado no mês de São Paulo, a economia nas cobranças comparáveis e os valores ainda previstos. O custo de referência é quanto o titular pagaria pelo mesmo acesso, inclusive zero para uma conta que só contratou por causa da estratégia. Referências ausentes deixam a economia parcial ou a apurar. O valor estimado do acesso promocional usa a união dos dias confirmados e o preço de referência atual, proporcional aos dias reais do mês ou do ciclo fixo configurado.
- As mudanças recebem revisão e identificador de operação. O histórico, os alertas e os dados são atualizados numa transação. Ao reassinar, o novo lançamento financeiro, seu custo comparável opcional e a nova renovação também são gravados juntos.
- O processo confere os alertas a partir das 9h em São Paulo. Usa webhooks privados de rotinas nativas, destinos do tipo lembrete na DM e chaves de idempotência. A entrega do lembrete dispensa uma chamada de IA. Novas contas sem uma rotina nominal recebem o lembrete geral com o link do painel. A exibição de push depende das preferências do usuário e do dispositivo.

## Operação

Requer Python 3.11 ou superior, dados de fuso horário, um agente permanente existente e um host Linux com systemd. O serviço escuta apenas em loopback. O proxy HTTPS encaminha `/tap/` para ele. A configuração `TAP_CONFIG` fora do repositório contém `owner`, `org`, `agent`, `origin`, `upstream` (endereço interno do agentes.chat) e `port`. `TAP_DB` aponta para um diretório persistente com acesso limitado ao serviço. As credenciais do conector e os endereços privados de rotina ficam nesse banco.

Com a sessão do titular, abra `/tap/` e use **Conectar o agente e os lembretes**. A configuração é repetível. Ela restringe a conexão pessoal TAP ao agente escolhido entre os agentes existentes, retira as integrações externas desse agente dedicado e registra as rotinas de lembrete. O agentes.chat pode conceder conexões pessoais a agentes novos por padrão. Ao mudar a composição do workspace, reexecute a configuração pelo mesmo endpoint autenticado para rever o acesso.

Para fazer um backup consistente com o serviço em uso, use a API de backup do SQLite ou o comando `.backup` da CLI num destino privado. O backup contém dados financeiros e segredos do conector. A implantação preserva o arquivo de estado.

## Testes

```sh
python3 -m unittest discover -s extensions/tap-planner -v
node --test extensions/tap-planner/test_ui.mjs
```

O teste de interface usa o Chromium do Playwright instalado no workspace e dados fictícios locais.

## Aba da conversa

O shell web carrega `agent-tab.js` e usa a sessão nativa para identificar as rotas da conversa do gestor. A aba **Assinaturas** abre o painel no espaço da conversa, preservando a barra lateral, o cabeçalho e o histórico. O endereço da DM com `#assinaturas` abre o Resumo, com acesso de hoje, próxima ação, gastos do mês e rotação. A seção Contas inclui o histórico. Em Planejamento ficam a sequência, o calendário e os lembretes. Em Finanças ficam pagamentos, projeções e comparações. Os lembretes abrem `#assinaturas/planejamento`. O endereço privado independente continua atendendo clientes que não carregam o shell web.

`nginx.py` habilita o carregamento do módulo no virtual host existente e verifica a configuração antes de recarregar. Os demais virtual hosts e os bundles de upstream mantêm seu fluxo próprio. O painel reutiliza as fontes públicas do agentes.chat e, embutido, o tema da conversa.

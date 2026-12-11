// Luminara Search OS v5 Desktop Panel for Hermes Desktop (@hermes/plugin-sdk)
// MIT License - Uses safe DOM element creation and textContent only.

import { haptic, host } from '@hermes/plugin-sdk';

const LUMINARA_MCP_HTTP_URL = 'http://127.0.0.1:8796/api/agent/mcp?profile=adaptive';
const LUMINARA_CAPABILITIES_URL = 'http://127.0.0.1:8796/api/agent/capabilities';

function _buildDetailRow(labelText, valueText) {
  const row = document.createElement('div');
  row.style.display = 'flex';
  row.style.justifyContent = 'space-between';
  row.style.gap = '8px';
  row.style.fontSize = '12px';

  const label = document.createElement('span');
  label.textContent = labelText;

  const value = document.createElement('code');
  value.textContent = valueText;

  row.appendChild(label);
  row.appendChild(value);
  return row;
}

function _buildLuminaraPanel() {
  const container = document.createElement('section');
  container.className = 'luminara-search-hermes-panel';
  container.style.display = 'flex';
  container.style.flexDirection = 'column';
  container.style.gap = '10px';
  container.style.padding = '12px';

  const title = document.createElement('h3');
  title.textContent = 'Luminara Search OS v5';
  title.style.margin = '0';

  const statusText = document.createElement('p');
  const gateway = host && host.state && host.state.gateway ? String(host.state.gateway.get()) : 'local';
  statusText.textContent = 'Adaptive 2-tool profile ready (' + gateway + ')';
  statusText.style.margin = '0';

  const details = document.createElement('div');
  details.style.display = 'flex';
  details.style.flexDirection = 'column';
  details.style.gap = '6px';
  details.appendChild(_buildDetailRow('MCP Endpoint', LUMINARA_MCP_HTTP_URL));
  details.appendChild(_buildDetailRow('Stdio Profile', 'python -m forge mcp-stdio --profile adaptive'));
  details.appendChild(_buildDetailRow('Frozen Tools', 'discover_tools, web_search'));

  const checkButton = document.createElement('button');
  checkButton.type = 'button';
  checkButton.textContent = 'Verify Luminara Daemon';
  checkButton.addEventListener('click', async () => {
    if (typeof haptic === 'function') {
      haptic('tap');
    }
    try {
      const response = await fetch(LUMINARA_CAPABILITIES_URL);
      const message = response.ok
        ? 'Luminara daemon online (HTTP ' + response.status + ')'
        : 'Luminara daemon returned HTTP ' + response.status;
      statusText.textContent = message;
      if (host && typeof host.notify === 'function') {
        host.notify({ kind: response.ok ? 'info' : 'warning', message });
      }
    } catch (error) {
      const message = 'Luminara daemon unreachable: ' + String(error);
      statusText.textContent = message;
      if (host && typeof host.notify === 'function') {
        host.notify({ kind: 'error', message });
      }
    }
  });

  container.appendChild(title);
  container.appendChild(statusText);
  container.appendChild(details);
  container.appendChild(checkButton);
  return container;
}

export default {
  id: 'luminara-search',
  name: 'Luminara Search',
  register(ctx) {
    ctx.register({
      id: 'luminara-search-pane',
      area: 'panes',
      title: 'Luminara Search',
      data: { placement: 'right', width: '280px' },
      render: () => _buildLuminaraPanel(),
    });
  },
};

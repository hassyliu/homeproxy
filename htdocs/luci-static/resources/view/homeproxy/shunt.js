/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require dom';
'require form';
'require rpc';
'require uci';
'require ui';
'require validation';
'require view';

'require homeproxy as hp';

let stubValidator = {
	factory: validation,
	apply(type, value, args) {
		if (value != null)
			this.value = value;

		return validation.types[type].apply(this, args);
	},
	assert(condition) {
		return !!condition;
	}
};

/* 把多行文本拆成去重、去空的数组 */
function splitLines(value) {
	let res = [];

	for (let i of (value || '').split(/[\r\n]+/)) {
		i = i.trim();
		if (i && !res.includes(i))
			res.push(i);
	}

	return res;
}

/* 多行文本框 <-> UCI list 之间的转换 */
function listTextValue(section, option, title, description, check, errmsg) {
	let o = section.option(form.TextValue, option, title, description);
	o.rows = 8;
	o.monospace = true;
	o.modalonly = true;
	/*
	 * 不能覆盖 cfgvalue：LuCI 加载时会以 cfgvalue(section_id, value) 两个参数
	 * 写入缓存，覆盖后缓存丢失，文本框显示为空。这里在 load 阶段把 list 拼成多行文本。
	 */
	o.load = function(section_id) {
		let value = uci.get(this.uciconfig || this.section.uciconfig || this.map.config,
			this.ucisection || section_id, this.ucioption || this.option);
		return Array.isArray(value) ? value.join('\n') : (value || '');
	};
	o.write = function(section_id, value) {
		let list = splitLines(value);
		if (list.length)
			return this.map.data.set(this.uciconfig || this.section.uciconfig || this.map.config,
				this.ucisection || section_id, this.ucioption || this.option, list);
		else
			return this.remove(section_id);
	};
	o.validate = function(section_id, value) {
		for (let i of splitLines(value))
			if (!check(i))
				return _('Expecting: %s').format(errmsg) + ' (' + i + ')';

		return true;
	};

	return o;
}

const callGeositeList = rpc.declare({
	object: 'luci.homeproxy',
	method: 'geosite_list_read',
	expect: { 'names': [] }
});

const callGeositeFetch = rpc.declare({
	object: 'luci.homeproxy',
	method: 'geosite_fetch',
	params: ['name'],
	expect: { '': {} }
});

/* 常用列表：没有输入搜索词时优先显示，说明文字也参与搜索 */
const geosite_popular = [
	['openai', 'ChatGPT / OpenAI'],
	['anthropic', 'Claude / Anthropic'],
	['google-gemini', 'Google Gemini'],
	['category-ai-!cn', _('AI services outside China')],
	['google', 'Google'],
	['youtube', 'YouTube'],
	['netflix', 'Netflix'],
	['disney', 'Disney+'],
	['spotify', 'Spotify'],
	['telegram', 'Telegram'],
	['twitter', 'X (Twitter)'],
	['facebook', 'Facebook'],
	['instagram', 'Instagram'],
	['tiktok', 'TikTok'],
	['github', 'GitHub'],
	['microsoft', _('Microsoft')],
	['apple', _('Apple')],
	['steam', 'Steam'],
	['category-games', _('Games')],
	['bilibili', _('Bilibili')],
	['category-ads-all', _('Advertisements')],
	['category-porn', _('Adult sites')],
	['gfw', _('GFW list')],
	['geolocation-!cn', _('Sites outside China')],
	['cn', _('Sites in China')]
];

const geosite_css = `
.hp-geosite-chips { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 4px; }
.hp-geosite-chips:empty { display: none; }
.hp-geosite-chip { display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px;
	border: 1px solid rgba(128, 128, 128, .5); border-radius: 4px; }
.hp-geosite-chip a { cursor: pointer; text-decoration: none; }
.hp-geosite-chip.failed { border-color: #d9534f; }
.hp-geosite input.hp-geosite-search { width: 100%; max-width: 100%; box-sizing: border-box; margin: 0; }
.hp-geosite-results { max-height: 16em; overflow-y: auto; margin-top: 4px;
	border: 1px solid rgba(128, 128, 128, .5); border-radius: 4px; }
.hp-geosite-results label { display: flex; align-items: center; gap: 8px; width: auto; margin: 0;
	padding: 4px 8px; cursor: pointer; text-align: left; float: none; }
.hp-geosite-results label:hover { background: rgba(128, 128, 128, .2); }
.hp-geosite-results input[type="checkbox"] { flex: none; margin: 0; }
.hp-geosite-results small, .hp-geosite-note { opacity: .7; }
.hp-geosite-note { padding: 4px 8px; }
`;

/* 可搜索的域名规则列表多选控件 */
const UIGeositeSelect = ui.AbstractElement.extend({
	max_results: 100,

	__init__(value, names, options) {
		this.values = L.toArray(value);
		this.names = names;
		this.options = Object.assign({ optional: true }, options);
		this.states = {};
		this.queue = Promise.resolve();
	},

	render() {
		const descriptions = new Map(geosite_popular);
		const available = new Set(this.names);

		/* 常用的排在前面，其余保持字母顺序 */
		this.entries = [
			...geosite_popular.map(([name]) => name).filter((name) => available.has(name)),
			...this.names.filter((name) => !descriptions.has(name))
		].map((name) => {
			const description = descriptions.get(name) || '';
			return { name, description, text: (name + ' ' + description).toLowerCase() };
		});

		this.chipsEl = E('div', { 'class': 'hp-geosite-chips' });
		this.resultsEl = E('div', { 'class': 'hp-geosite-results' });
		this.searchEl = E('input', {
			'id': this.options.id ? 'widget.' + this.options.id : null,
			'class': 'cbi-input-text hp-geosite-search',
			'type': 'text',
			'autocomplete': 'off',
			'spellcheck': 'false',
			'placeholder': _('Search, e.g. netflix'),
			'disabled': this.options.disabled ? '' : null,
			'input': () => this.renderResults(),
			'keydown': (ev) => {
				if (ev.key !== 'Enter')
					return;

				/* 回车选中第一个尚未选择的结果 */
				ev.preventDefault();
				const entry = this.searchEl.value.trim() ?
					this.search().find((e) => !this.values.includes(e.name)) : null;
				if (entry)
					this.toggle(entry.name, true);
			}
		});

		this.node = E('div', { 'id': this.options.id, 'class': 'hp-geosite' }, [
			E('style', {}, [ geosite_css ]),
			this.chipsEl,
			this.searchEl,
			this.resultsEl
		]);
		dom.bindClassInstance(this.node, this);

		this.renderChips();
		this.renderResults();

		return this.node;
	},

	search() {
		const query = this.searchEl.value.trim().toLowerCase();
		if (!query)
			return this.entries;

		const words = query.split(/\s+/);
		const rank = (e) => (e.name === query) ? 0 : (e.name.startsWith(query) ? 1 : 2);

		/* Array.sort 是稳定排序，同级结果保持原有顺序 */
		return this.entries
			.filter((e) => words.every((w) => e.text.includes(w)))
			.sort((a, b) => rank(a) - rank(b));
	},

	renderResults() {
		const matches = this.search();
		const rows = matches.slice(0, this.max_results).map((e) => E('label', {}, [
			E('input', {
				'type': 'checkbox',
				'checked': this.values.includes(e.name) ? '' : null,
				'disabled': this.options.disabled ? '' : null,
				'change': (ev) => this.toggle(e.name, ev.target.checked)
			}),
			E('span', {}, [ e.name ]),
			e.description ? E('small', {}, [ e.description ]) : ''
		]));

		if (!this.names.length)
			rows.push(E('div', { 'class': 'hp-geosite-note' },
				[ _('Domain rule list is unavailable, please update it on the service status page.') ]));
		else if (!matches.length)
			rows.push(E('div', { 'class': 'hp-geosite-note' }, [ _('No matching list.') ]));
		else if (matches.length > this.max_results)
			rows.push(E('div', { 'class': 'hp-geosite-note' },
				[ _('%d more, type to narrow down the results.').format(matches.length - this.max_results) ]));

		dom.content(this.resultsEl, rows);
	},

	renderChips() {
		dom.content(this.chipsEl, this.values.map((name) => {
			const state = this.states[name];

			return E('span', {
				'class': 'hp-geosite-chip' + (state === 'failed' ? ' failed' : ''),
				'title': (state === 'failed') ? _('Download failed, it will be retried when the service starts.') : null
			}, [
				name,
				(state === 'loading') ? E('small', {}, [ _('Downloading...') ]) : '',
				(state === 'failed') ? E('small', {}, [ _('Download failed') ]) : '',
				this.options.disabled ? '' : E('a', {
					'title': _('Delete'),
					'click': (ev) => {
						ev.preventDefault();
						this.toggle(name, false);
						this.renderResults();
					}
				}, [ '✕' ])
			]);
		}));
	},

	toggle(name, selected) {
		if (this.options.disabled || selected === this.values.includes(name))
			return;

		if (selected) {
			this.values = [...this.values, name];
			this.download(name);
		} else
			this.values = this.values.filter((v) => v !== name);

		this.renderChips();
		/* 保留滚动位置：只同步勾选状态，不重建结果列表 */
		for (let row of this.resultsEl.querySelectorAll('label'))
			if (row.querySelector('span').textContent === name)
				row.querySelector('input').checked = selected;

		this.node.setAttribute('data-changed', true);
		this.node.dispatchEvent(new CustomEvent('widget-change', { bubbles: true }));
	},

	/* 选中后立即下载，逐个进行以免请求超时；失败时服务启动会再次尝试 */
	download(name) {
		this.states[name] = 'loading';
		this.queue = this.queue
			.then(() => L.resolveDefault(callGeositeFetch(name), {}))
			.then((res) => {
				this.states[name] = res?.result ? null : 'failed';
				this.renderChips();
			});
	},

	getValue() {
		return this.values;
	},

	setValue(value) {
		this.values = L.toArray(value);
		this.renderChips();
		this.renderResults();
	}
});

const CBIGeositeSelect = form.Value.extend({
	__name__: 'CBI.GeositeSelect',

	renderWidget(section_id, option_index, cfgvalue) {
		return new UIGeositeSelect(cfgvalue, this.names || [], {
			id: this.cbid(section_id),
			disabled: (this.readonly != null) ? this.readonly : this.map.readonly
		}).render();
	}
});

return view.extend({
	load() {
		return Promise.all([
			uci.load('homeproxy'),
			L.resolveDefault(callGeositeList(), [])
		]);
	},

	render(data) {
		let m, s, o;

		/* 缓存所有节点 */
		let proxy_nodes = {};
		uci.sections(data[0], 'node', (res) => {
			let nodeaddr = ((res.type === 'direct') ? res.override_address : res.address) || '',
			    nodeport = ((res.type === 'direct') ? res.override_port : res.port) || '';

			proxy_nodes[res['.name']] =
				String.format('[%s] %s', res.type, res.label || ((stubValidator.apply('ip6addr', nodeaddr) ?
					String.format('[%s]', nodeaddr) : nodeaddr) + ':' + nodeport));
		});

		m = new form.Map('homeproxy', _('Shunt Rules'),
			_('Send matched domains / IPs to a specified node. These rules take priority over the routing settings on the client page, and are matched from top to bottom.') +
			'<br/>' +
			_('Domain rules take effect after the domain is resolved again, it is recommended to clear the DNS cache of the client device after changing.'));

		s = m.section(form.GridSection, 'shunt_rule');
		s.addremove = true;
		s.rowcolors = true;
		s.sortable = true;
		s.nodescriptions = true;
		s.modaltitle = L.bind(hp.loadModalTitle, this, _('Shunt rule'), _('Add a shunt rule'), data[0]);
		s.sectiontitle = L.bind(hp.loadDefaultLabel, this, data[0]);
		s.renderSectionAdd = L.bind(hp.renderSectionAdd, this, s);

		o = s.option(form.Value, 'label', _('Label'));
		o.load = L.bind(hp.loadDefaultLabel, this, data[0]);
		o.validate = L.bind(hp.validateUniqueValue, this, data[0], 'shunt_rule', 'label');
		o.modalonly = true;

		o = s.option(form.Flag, 'enabled', _('Enable'));
		o.default = o.enabled;
		o.rmempty = false;
		o.editable = true;

		o = s.option(form.ListValue, 'outbound', _('Outbound'),
			_('Node to use for matched traffic.'));
		o.value('direct-out', _('Direct'));
		o.value('block-out', _('Block'));
		for (let i in proxy_nodes)
			o.value(i, proxy_nodes[i]);
		o.rmempty = false;
		o.editable = true;

		o = s.option(form.DummyValue, '_summary', _('Match'));
		o.modalonly = false;
		o.textvalue = function(section_id) {
			let lists = L.toArray(uci.get(data[0], section_id, 'geosite')),
			    domains = uci.get(data[0], section_id, 'domain_suffix') || [],
			    ips = uci.get(data[0], section_id, 'ip_cidr') || [];

			if (!Array.isArray(domains))
				domains = [domains];
			if (!Array.isArray(ips))
				ips = [ips];

			let res = [];
			if (lists.length > 4)
				res.push(lists.slice(0, 3).join(', '), _('%d lists in total').format(lists.length));
			else if (lists.length)
				res.push(lists.join(', '));
			if (domains.length)
				res.push(_('%d domains').format(domains.length));
			if (ips.length)
				res.push(_('%d IPs').format(ips.length));

			return res.length ? res.join(', ') : _('None');
		};

		o = s.option(CBIGeositeSelect, 'geosite', _('Domain rule list'),
			_('Search and tick the sites or categories to match. Suffix <code>@cn</code> / <code>@!cn</code> / <code>@ads</code> means only the domains of it accessible in China / outside China / used for ads.'));
		o.names = data[1];
		o.modalonly = true;

		listTextValue(s, 'domain_suffix', _('Domain'),
			_('One domain per line. A domain also matches all of its subdomains, e.g. <code>google.com</code> matches <code>www.google.com</code>.'),
			(v) => stubValidator.apply('hostname', v), _('valid hostname'));

		listTextValue(s, 'ip_cidr', _('IP / IP CIDR'),
			_('One entry per line, e.g. <code>1.1.1.1</code> or <code>91.108.0.0/16</code>.'),
			/* validation.types 里没有 or(cidr, ipaddr) 这种组合键，需分别校验 */
			(v) => stubValidator.apply('cidr', v) || stubValidator.apply('ipaddr', v),
			_('valid IP address or CIDR'));

		return m.render();
	}
});

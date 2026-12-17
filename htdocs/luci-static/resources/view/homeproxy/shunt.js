/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require form';
'require uci';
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

return view.extend({
	load() {
		return Promise.all([
			uci.load('homeproxy')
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
			let domains = uci.get(data[0], section_id, 'domain_suffix') || [],
			    ips = uci.get(data[0], section_id, 'ip_cidr') || [];

			if (!Array.isArray(domains))
				domains = [domains];
			if (!Array.isArray(ips))
				ips = [ips];

			let res = [];
			if (domains.length)
				res.push(_('%d domains').format(domains.length));
			if (ips.length)
				res.push(_('%d IPs').format(ips.length));

			return res.length ? res.join(', ') : _('None');
		};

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

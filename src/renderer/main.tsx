import { render } from 'solid-js/web';
import App from './App';

/**
 * 渲染进程入口。
 *
 * 令牌层先加载（design-system/tokens.css），组件层样式后加载（styles/app.css），
 * 这样组件层里的 var(--*) 一定解析得到。
 */
import '../../design-system/tokens.css';
import './styles/app.css';

const root = document.getElementById('root');
if (!root) {
  throw new Error('渲染根节点 #root 不存在，index.html 与 main.tsx 不匹配');
}

render(() => <App />, root);

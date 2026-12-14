"""
错误模型的跨包识别测试：形状对但类不同的错误必须被认出来。

【为什么专门测这一条】
宿主里已经有自己的一套错误类。SDK 抛出的同类错误在那边 isinstance 不成立，
如果判定只靠 isinstance，403 与 404 的 Fail-Closed 会退化成 failOpen：本该阻断的
请求被当成网络抖动放过去，模型继续用错口径作答，而且没有任何报错。
这类退化不会让任何一条用例变红，只能靠这里直接断言形态判定。
"""

import urllib.error

from cep_sdk_py.errors import (
    ERROR_CODES,
    CepApiError,
    CepUnavailableError,
    MountConfigError,
    classify_cep_error,
    is_cep_api_error,
    is_cep_unavailable_error,
    should_fail_closed,
    status_of,
)


class ForeignApiError(Exception):
    """模拟另一个包里的错误类：类名不同，但形态与本包的拒绝错误一致。"""

    def __init__(self, message, code='cep_api_error', status=403, allow_continue=False):
        super().__init__(message)
        self.code = code
        self.status = status
        self.allow_continue = allow_continue


class ForeignUnavailableError(Exception):
    """模拟另一个包里的不可达错误。"""

    def __init__(self, message, status=503):
        super().__init__(message)
        self.status = status
        self.code = 'cep_unavailable'


def test_shape_recognized_even_when_class_differs():
    """形状对但类不同：必须认成业务拒绝，并判定为 Fail-Closed。"""
    error = ForeignApiError('CEP 拒绝了请求：没有该场景的读取 scope')
    assert is_cep_api_error(error) is True
    assert should_fail_closed(error) is True
    assert classify_cep_error(error) == 'api'
    assert is_cep_unavailable_error(error) is False
    assert status_of(error) == 403


def test_shape_recognized_when_given_as_dict():
    """对方给的是字典时同样要认：跨包时字段可能来自一次序列化。"""
    error = {'name': 'CepApiError', 'code': 'cep_api_error', 'status': 404, 'allowContinue': False}
    assert is_cep_api_error(error) is True
    assert classify_cep_error(error) == 'api'


def test_network_error_stays_out_of_api_bucket():
    """网络错误与业务拒绝必须分开：把不可达当成拒绝会让一次抖动变成整体失败。"""
    network = urllib.error.URLError('连接被拒绝')
    assert is_cep_api_error(network) is False
    assert should_fail_closed(network) is False
    assert classify_cep_error(network) == 'other'
    assert is_cep_unavailable_error(network) is False


def test_5xx_is_unavailable_not_api():
    """5xx 是「这次没拿到」，可回落缓存；它不属于 Fail-Closed。"""
    error = ForeignUnavailableError('上游 503')
    assert is_cep_api_error(error) is False
    assert is_cep_unavailable_error(error) is True
    assert classify_cep_error(error) == 'unavailable'


def test_allow_continue_overrides_4xx():
    """allow_continue 为真时一律不算 Fail-Closed：服务端已经明确说可以继续。"""
    error = {'status': 403, 'allowContinue': True}
    assert is_cep_api_error(error) is False
    assert classify_cep_error(error) == 'other'


def test_own_classes_carry_the_three_fields():
    """本包的错误同样暴露 code、status、allow_continue 三个可读字段。"""
    mount = MountConfigError('工具 t 的 channel 取值不对', {'toolName': 't'})
    assert mount.code == ERROR_CODES['MOUNT_CONFIG']
    assert mount.status is None
    assert mount.allow_continue is False
    assert mount.name == 'MountConfigError'

    api = CepApiError({'status': 403, 'message': '无 scope', 'allowContinue': False})
    assert api.code == ERROR_CODES['CEP_API']
    assert api.status == 403
    assert is_cep_api_error(api) is True

    unavailable = CepUnavailableError('连不上', RuntimeError('timeout'))
    assert unavailable.allow_continue is True
    assert is_cep_unavailable_error(unavailable) is True
    assert is_cep_api_error(unavailable) is False


def test_status_from_details():
    """status 也可能落在 details 里（宿主把服务端错误整份塞进来时）。"""

    class Nested(Exception):
        pass

    error = Nested('拒绝')
    error.details = {'status': 422}
    assert status_of(error) == 422
    assert is_cep_api_error(error) is True


def test_non_objects_are_not_errors():
    """标量不是错误：判定不能因为拿到字符串就抛异常。"""
    for value in (None, 'x', 42, True):
        assert is_cep_api_error(value) is False
        assert is_cep_unavailable_error(value) is False
        assert classify_cep_error(value) == 'other'
